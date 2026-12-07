/**
 * Trade manager. Owns every open trade from fill to exit.
 *
 * Entry places a market order with a stop and target resting at the broker,
 * so a position stays protected even if this process dies. While a trade is
 * open the manager applies its plan (breakeven, trailing, time stop) and,
 * when it closes, feeds the result back into everything that learns.
 */

import {
  applyManagement,
  openSimPosition,
  type SimPosition,
} from "../backtest/simPosition";
import type { Clock } from "../core/clock";
import { roundToTick } from "../core/instruments";
import { errorMessage, type ScopedLogger } from "../core/logger";
import { tradingDay } from "../core/time";
import {
  err,
  ok,
  type Bar,
  type Candidate,
  type ExitReason,
  type Features,
  type InstrumentSpec,
  type ManagementPlan,
  type Result,
  type TradingMode,
} from "../core/types";
import type { Bandit } from "../learning/bandit";
import type { Lessons } from "../learning/lessons";
import type { OpenExposure, RiskEngine } from "../risk/riskEngine";
import type { Journal, TradeRow } from "../storage/journal";
import type { Broker, BrokerPosition, ExitFill } from "./broker";

interface Managed {
  trade: TradeRow;
  pos: SimPosition;
  barsSinceReview: number;
  /** The contract size the broker holds the position in, by exchange root: "NQ" or "MNQ" */
  vehicle: string;
}

export interface OpenArgs {
  candidate: Candidate;
  candidateId: number;
  qty: number;
  thesis: string | null;
  plan: ManagementPlan;
  lessonsUsed: number[];
  /** The contract size to send the order in (see RiskDecision.vehicle); the market's smallest when left out */
  vehicle?: string;
}

export type TradeClosedListener = (trade: TradeRow) => void;

export class TradeManager {
  private managed = new Map<string, Managed>();
  private listeners: TradeClosedListener[] = [];
  private seq = 0;

  constructor(
    private broker: Broker,
    private journal: Journal,
    private risk: RiskEngine,
    private bandit: Bandit,
    private lessons: Lessons,
    private instruments: Map<string, InstrumentSpec>,
    private clock: Clock,
    private log: ScopedLogger
  ) {}

  get mode(): TradingMode {
    return this.broker.mode;
  }

  onTradeClosed(listener: TradeClosedListener): void {
    this.listeners.push(listener);
  }

  openTrades(): TradeRow[] {
    return [...this.managed.values()].map((m) => m.trade);
  }

  has(symbol: string): boolean {
    return this.managed.has(symbol);
  }

  private spec(symbol: string): InstrumentSpec {
    const spec = this.instruments.get(symbol);
    if (!spec) throw new Error(`Unknown instrument ${symbol}`);
    return spec;
  }

  /**
   * The contract a market's trades go in when the size check named none:
   * its smallest size. `instruments` holds every size, by exchange root.
   */
  private baseRoot(symbol: string): string | null {
    let best: InstrumentSpec | null = null;
    for (const s of this.instruments.values()) {
      if (s.symbol === symbol && (!best || s.miniEquivalent < best.miniEquivalent)) best = s;
    }
    return best?.root ?? null;
  }

  /** The contract a recorded trade is held in. */
  private rootOf(t: TradeRow): string {
    return t.vehicle ?? this.baseRoot(t.symbol) ?? t.symbol;
  }

  /** Dollars at risk between entry and the initial stop, for the whole position. */
  private initialRiskUsd(t: TradeRow): number {
    const spec = this.spec(this.rootOf(t));
    return (
      (Math.abs(t.entryPrice - t.initialStop) / spec.tickSize) * spec.tickValue * t.qty
    );
  }

  /** Open profit or loss across all managed trades, before exit fees. */
  unrealized(): number {
    let total = 0;
    for (const m of this.managed.values()) {
      const price = this.broker.lastPrice(m.vehicle);
      if (price === null) continue;
      const spec = this.spec(m.vehicle);
      const dir = m.trade.side === "long" ? 1 : -1;
      total +=
        (((price - m.trade.entryPrice) * dir) / spec.tickSize) *
        spec.tickValue *
        m.trade.qty;
    }
    return total;
  }

  /** Open result of one trade in R, or null when there is no price. */
  openR(symbol: string): number | null {
    const m = this.managed.get(symbol);
    const price = m ? this.broker.lastPrice(m.vehicle) : null;
    if (!m || price === null || !(m.pos.initialRisk > 0)) return null;
    const dir = m.trade.side === "long" ? 1 : -1;
    return ((price - m.trade.entryPrice) * dir) / m.pos.initialRisk;
  }

  /**
   * Everything the account is exposed to, including positions this engine
   * did not open. Those count against limits but are never touched.
   */
  exposures(brokerPositions: BrokerPosition[]): OpenExposure[] {
    return brokerPositions.map((p) => {
      const spec = this.instruments.get(p.symbol);
      return {
        symbol: p.symbol,
        market: spec?.symbol,
        side: p.side,
        qty: p.qty,
        miniEquivalent: spec?.miniEquivalent ?? 1,
        group: spec?.group ?? "equity_index",
        // The broker names the contract held; a managed trade knows which it went in.
        managed: [...this.managed.values()].some((m) => m.vehicle === p.symbol),
      };
    });
  }

  // -- entry ----------------------------------------------------------------

  async open(args: OpenArgs): Promise<Result<TradeRow>> {
    const { candidate: c } = args;
    // The candidate names the market; the size check names the contract size the order goes in.
    const vehicle = args.vehicle ?? this.baseRoot(c.symbol);
    if (!vehicle) return err(`Unknown instrument ${c.symbol}`);
    const spec = this.spec(vehicle);
    if (this.managed.has(c.symbol)) return err(`Already managing ${c.symbol}`);

    const tag = `mai-${this.clock.now().toString(36)}-${(this.seq++).toString(36)}`;
    const fill = await this.broker.enter({
      symbol: vehicle,
      side: c.side,
      qty: args.qty,
      refPrice: this.broker.lastPrice(vehicle) ?? c.entry,
      stopPrice: c.stop,
      targetPrice: c.target,
      tag,
    });
    if (!fill.ok) return err(fill.error);

    const id = this.journal.insertTrade({
      candidateId: args.candidateId,
      mode: this.broker.mode,
      symbol: c.symbol,
      contractId: spec.contractId ?? null,
      vehicle,
      strategyId: c.strategyId,
      strategyName: c.strategyName,
      side: c.side,
      qty: args.qty,
      entryT: fill.value.t,
      entryPrice: fill.value.price,
      initialStop: fill.value.stopPrice,
      targetPrice: fill.value.targetPrice,
      thesis: args.thesis,
      plan: args.plan,
      regime: c.regime,
      session: c.session,
      lessonsUsed: args.lessonsUsed,
      brokerRefs: fill.value.refs,
    });
    const trade = this.journal.getTrade(id) as TradeRow;

    this.managed.set(c.symbol, {
      trade,
      pos: openSimPosition({
        side: c.side,
        entry: fill.value.price,
        stop: fill.value.stopPrice,
        target: fill.value.targetPrice,
        entryT: fill.value.t,
        plan: args.plan,
      }),
      barsSinceReview: 0,
      vehicle,
    });
    this.risk.recordEntry(fill.value.t);

    this.log.info(
      `Opened ${c.side} ${args.qty} ${vehicle}${vehicle !== c.symbol ? ` on ${c.symbol}` : ""} at ${fill.value.price} (stop ${fill.value.stopPrice}, target ${fill.value.targetPrice})`,
      { tradeId: id, strategy: c.strategyName, mode: this.broker.mode }
    );
    return ok(trade);
  }

  // -- management -----------------------------------------------------------

  /**
   * Apply the management plan at the close of a signal-timeframe bar.
   * Returns the symbols whose positions were closed by the plan.
   */
  async onSignalBar(symbol: string, bar: Bar, features: Features | null): Promise<void> {
    const m = this.managed.get(symbol);
    if (!m) return;

    const spec = this.spec(symbol);
    const dir = m.pos.side === "long" ? 1 : -1;
    m.pos.mfe = Math.max(
      m.pos.mfe,
      ((m.pos.side === "long" ? bar.h : bar.l) - m.pos.entry) * dir
    );
    m.pos.mae = Math.max(
      m.pos.mae,
      (m.pos.entry - (m.pos.side === "long" ? bar.l : bar.h)) * dir
    );
    m.pos.barsHeld++;
    m.barsSinceReview++;

    if (m.pos.plan.timeStopBars && m.pos.barsHeld >= m.pos.plan.timeStopBars) {
      await this.close(symbol, "time_stop");
      return;
    }

    const before = m.pos.stop;
    const atr = features?.atr ?? m.pos.initialRisk;
    if (applyManagement(m.pos, bar.c, atr, spec.tickSize)) {
      await this.pushStop(m, before);
    }
  }

  /** Send a changed stop to the broker, reverting locally if the broker refuses. */
  private async pushStop(m: Managed, previous: number): Promise<boolean> {
    const moved = await this.broker.moveStop(m.vehicle, m.pos.stop);
    if (!moved.ok) {
      this.log.warn(`Could not move the stop on ${m.trade.symbol}`, { error: moved.error });
      m.pos.stop = previous;
      return false;
    }
    m.trade.stopPrice = m.pos.stop;
    this.journal.updateTrade(m.trade.id, { stopPrice: m.pos.stop });
    this.log.info(`Moved the stop on ${m.trade.symbol} from ${previous} to ${m.pos.stop}`);
    return true;
  }

  /** Pull the stop in to a given distance behind price. Never loosens it. */
  async tighten(symbol: string, distance: number): Promise<boolean> {
    const m = this.managed.get(symbol);
    const price = m ? this.broker.lastPrice(m.vehicle) : null;
    if (!m || price === null) return false;

    const spec = this.spec(symbol);
    const long = m.pos.side === "long";
    const floor = spec.minStopTicks * spec.tickSize * 0.5;
    const proposed = roundToTick(
      price - (long ? 1 : -1) * Math.max(distance, floor),
      spec.tickSize
    );
    const better = long ? proposed > m.pos.stop : proposed < m.pos.stop;
    if (!better) return false;

    const before = m.pos.stop;
    m.pos.stop = proposed;
    return this.pushStop(m, before);
  }

  /** Trades that are due a thesis review. */
  dueForReview(everyBars: number): TradeRow[] {
    return [...this.managed.values()]
      .filter((m) => m.barsSinceReview >= everyBars)
      .map((m) => m.trade);
  }

  markReviewed(symbol: string): void {
    const m = this.managed.get(symbol);
    if (m) m.barsSinceReview = 0;
  }

  barsHeld(symbol: string): number {
    return this.managed.get(symbol)?.pos.barsHeld ?? 0;
  }

  // -- exit -----------------------------------------------------------------

  async close(symbol: string, reason: ExitReason): Promise<Result<TradeRow>> {
    const m = this.managed.get(symbol);
    if (!m) return err(`Not managing ${symbol}`);
    const res = await this.broker.close(m.vehicle, reason);
    if (!res.ok) {
      this.log.error(`Could not close ${symbol}`, { reason, error: res.error });
      return err(res.error);
    }
    return ok(this.finalize(m, res.value));
  }

  /** Close everything the engine manages. Returns symbols that failed to close. */
  async flattenAll(reason: ExitReason, why: string): Promise<string[]> {
    const failed: string[] = [];
    for (const symbol of [...this.managed.keys()]) {
      this.log.warn(`Flattening ${symbol}: ${why}`);
      const res = await this.close(symbol, reason);
      if (!res.ok) failed.push(symbol);
    }
    return failed;
  }

  /** Pick up positions closed by their resting stop or target. */
  async syncExits(): Promise<TradeRow[]> {
    let exits: ExitFill[];
    try {
      exits = await this.broker.pollExits();
    } catch (e) {
      this.log.warn("Exit poll failed", { error: errorMessage(e) });
      return [];
    }
    const closed: TradeRow[] = [];
    for (const exit of exits) {
      // The broker names the position by the instrument it holds, which may be the trade's mini.
      // The broker reports the contract that closed, by its root.
      const m = [...this.managed.values()].find((x) => x.vehicle === exit.symbol);
      if (m) closed.push(this.finalize(m, exit));
    }
    return closed;
  }

  private finalize(m: Managed, exit: ExitFill): TradeRow {
    const riskUsd = this.initialRiskUsd(m.trade);
    const r = riskUsd > 0 ? exit.pnl / riskUsd : 0;
    const risk = m.pos.initialRisk;

    // A stop that was moved in the trade's favor is a different event from
    // the original stop being hit, and usually closes a winner.
    const long = m.trade.side === "long";
    const moved = long
      ? m.pos.stop > m.trade.initialStop
      : m.pos.stop < m.trade.initialStop;
    const reason = exit.reason === "stop" && moved ? "trailing_stop" : exit.reason;

    this.journal.updateTrade(m.trade.id, {
      status: "closed",
      exitT: exit.t,
      exitPrice: exit.price,
      exitReason: reason,
      pnl: Number(exit.pnl.toFixed(2)),
      fees: Number(exit.fees.toFixed(2)),
      rMultiple: Number(r.toFixed(4)),
      mfeR: risk > 0 ? Number((m.pos.mfe / risk).toFixed(3)) : 0,
      maeR: risk > 0 ? Number((m.pos.mae / risk).toFixed(3)) : 0,
      stopPrice: m.pos.stop,
    });
    this.managed.delete(m.trade.symbol);

    // Feed the result to everything that learns from it.
    this.risk.recordClose(exit.pnl, exit.t);
    this.bandit.update(
      m.trade.strategyId,
      m.trade.regime ?? "unknown",
      m.trade.session ?? "unknown",
      r,
      1
    );
    this.lessons.recordOutcome(m.trade.lessonsUsed, r);

    const day = tradingDay(m.trade.entryT);
    const prior = this.journal.getDaily(day);
    this.journal.upsertDaily(day, {
      startBalance: this.risk.state.dayStartBalance,
      pnl: Number((((prior?.pnl as number) ?? 0) + exit.pnl).toFixed(2)),
      trades: ((prior?.trades as number) ?? 0) + 1,
      wins: ((prior?.wins as number) ?? 0) + (exit.pnl > 0 ? 1 : 0),
      fees: Number((((prior?.fees as number) ?? 0) + exit.fees).toFixed(2)),
    });

    const trade = this.journal.getTrade(m.trade.id) as TradeRow;
    const sign = exit.pnl >= 0 ? "+" : "-";
    this.log.info(
      `Closed ${trade.side} ${trade.qty} ${trade.symbol} at ${exit.price}: ${sign}$${Math.abs(exit.pnl).toFixed(2)} (${r.toFixed(2)}R, ${reason.replaceAll("_", " ")})`,
      { tradeId: trade.id, strategy: trade.strategyName }
    );

    for (const listener of this.listeners) {
      try {
        listener(trade);
      } catch (e) {
        this.log.warn("Trade-closed listener failed", { error: errorMessage(e) });
      }
    }
    return trade;
  }

  // -- restart --------------------------------------------------------------

  /**
   * Resume managing trades that were open when the engine last stopped.
   * A trade whose position has since closed is settled from the broker's
   * record on the next exit poll.
   */
  async restore(adopt?: (t: TradeRow) => Result<void>): Promise<number> {
    const open = this.journal.openTrades(this.broker.mode);
    for (const trade of open) {
      const vehicle = this.rootOf(trade);
      if (this.instruments.get(vehicle)?.symbol !== trade.symbol) {
        this.log.warn(`Open trade in ${trade.symbol}, which is no longer configured`, {
          tradeId: trade.id,
        });
        continue;
      }
      if (adopt) {
        const adopted = adopt(trade);
        if (!adopted.ok) {
          this.log.error(`Could not resume trade ${trade.id}`, { error: adopted.error });
          continue;
        }
      }
      const pos = openSimPosition({
        side: trade.side,
        entry: trade.entryPrice,
        stop: trade.stopPrice,
        target: trade.targetPrice,
        entryT: trade.entryT,
        plan: trade.plan,
      });
      // 1R is defined by the stop at entry, not by where it has been moved to.
      pos.initialRisk = Math.abs(trade.entryPrice - trade.initialStop);
      this.managed.set(trade.symbol, { trade, pos, barsSinceReview: 0, vehicle });
    }
    if (open.length > 0) this.log.info(`Resumed ${this.managed.size} open trade(s)`);
    return this.managed.size;
  }
}
