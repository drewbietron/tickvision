/**
 * A real-money account traded beside the engine's own.
 *
 * The engine's own account is the Practice account: it takes every setup,
 * and everything that learns, learns from it. A Book is a Trading Combine
 * or Express Funded account traded at the same time. It takes only setups
 * from strategies cleared for real money (src/learning/production.ts),
 * after the same analysis, with its own broker connection, risk engine,
 * position management and books. Its results do not feed the learning a
 * second time: the same setup on the Practice account already did.
 *
 * It keeps its records on a database connection of its own, which carries
 * its own account key, so its trades, days and equity never mix with the
 * Practice account's.
 */

import type { Clock } from "../core/clock";
import type { AppConfig } from "../core/config";
import { errorMessage, type Logger, type ScopedLogger } from "../core/logger";
import type { Bar, Candidate, ExitReason, Features, InstrumentSpec, Result } from "../core/types";
import type { AccountDirectory } from "../execution/accounts";
import type { Broker, BrokerPosition } from "../execution/broker";
import { TradeManager, type OpenArgs } from "../execution/tradeManager";
import type { Bandit } from "../learning/bandit";
import type { Lessons } from "../learning/lessons";
import { initialAccountState, RiskEngine, type EntryContext, type NewsWindow, type RiskDecision } from "../risk/riskEngine";
import { KvStore, type Db } from "../storage/db";
import { Journal, type TradeRow } from "../storage/journal";
import { rulesFor } from "../topstep/rules";
import { AccountDesk } from "./accountDesk";

export interface BookDeps {
  config: AppConfig;
  clock: Clock;
  /** A connection of its own to the engine's database */
  db: Db;
  broker: Broker;
  directory: AccountDirectory;
  allowedAccounts: string[] | null;
  accountId: string;
  instruments: Map<string, InstrumentSpec>;
  /** Every contract size an order may go in, by exchange root */
  tradables: Map<string, InstrumentSpec>;
  logger: Logger;
  /** Picks up a live position the broker still holds after a restart */
  adoptTrade?: (t: TradeRow) => Result<void>;
}

/** Learning is fed by the Practice account's trades; a real account's results would count the same setup twice. */
const QUIET_BANDIT = { update() {} } as unknown as Bandit;
const QUIET_LESSONS = { recordOutcome() {} } as unknown as Lessons;

export class Book {
  readonly journal: Journal;
  readonly kv: KvStore;
  readonly risk: RiskEngine;
  readonly trades: TradeManager;
  readonly desk: AccountDesk;
  private readonly log: ScopedLogger;
  private positions: BrokerPosition[] = [];
  private positionsAt = 0;
  brokerOk = false;

  constructor(private deps: BookDeps) {
    const { config, clock, db, broker, logger } = deps;
    this.log = logger.scope("real account");
    this.journal = new Journal(db, clock);
    this.kv = new KvStore(db, () => clock.now());
    // The desk replaces these with the account's own rules and state.
    const rules = rulesFor("combine", 50_000);
    this.risk = new RiskEngine(rules, config.risk, config.compliance, initialAccountState(rules, clock.now()));
    this.trades = new TradeManager(
      broker,
      this.journal,
      this.risk,
      QUIET_BANDIT,
      QUIET_LESSONS,
      deps.tradables,
      clock,
      logger.scope("real trades")
    );
    this.desk = new AccountDesk({
      config,
      clock,
      kv: this.kv,
      journal: this.journal,
      broker,
      directory: deps.directory,
      allowedAccounts: deps.allowedAccounts,
      startAccount: deps.accountId,
      // Its own: the engine's own account is remembered where it always was.
      selectionKey: `book_selected:${deps.accountId}`,
      risk: this.risk,
      instruments: deps.instruments,
      log: logger.scope("real account"),
      busy: () => this.trades.openTrades().length > 0,
    });
  }

  get id(): string {
    return this.deps.accountId;
  }

  get name(): string {
    return this.desk.selectedName ?? this.deps.accountId;
  }

  get ready(): boolean {
    return this.desk.ready && this.desk.selectedId === this.deps.accountId;
  }

  async start(): Promise<void> {
    await this.desk.start();
    if (this.desk.selectedId !== this.deps.accountId) {
      this.log.error(`Could not start on account ${this.deps.accountId}: ${this.desk.detail}`);
      return;
    }
    this.brokerOk = this.desk.ready;
    const resumed = await this.trades.restore(this.deps.adoptTrade);
    this.log.info(
      `${this.name} is traded beside the Practice account, for strategies cleared for real money only${resumed ? `; resumed ${resumed} open trade(s)` : ""}`
    );
  }

  onPrice(root: string, price: number, t: number): void {
    this.deps.broker.onPrice(root, price, t);
  }

  onBar(root: string, bar: Bar, barMs: number): void {
    this.deps.broker.onBar(root, bar, barMs);
  }

  async onSignalBar(symbol: string, bar: Bar, features: Features | null): Promise<void> {
    await this.trades.onSignalBar(symbol, bar, features);
  }

  /** The side held in a market, if any. */
  sideIn(symbol: string): "long" | "short" | null {
    return this.trades.openTrades().find((t) => t.symbol === symbol)?.side ?? null;
  }

  async brokerPositions(force = false): Promise<BrokerPosition[]> {
    const now = this.deps.clock.now();
    if (force || now - this.positionsAt > 5000) {
      const res = await this.deps.broker.positions();
      if (res.ok) {
        this.positions = res.value;
        this.positionsAt = now;
        this.brokerOk = true;
      } else {
        this.brokerOk = false;
      }
    }
    return this.positions;
  }

  /** Settle what the latest prices closed, and act on the account's own risk limits. */
  async afterPrices(newsFor: (group: InstrumentSpec["group"]) => NewsWindow, priceOf: (symbol: string) => number | null): Promise<void> {
    const now = this.deps.clock.now();
    await this.trades.syncExits();
    this.risk.setUnrealized(this.trades.unrealized());
    for (const action of this.risk.monitor(now, this.trades.openTrades().length > 0)) {
      if (action.type === "flatten_all") {
        const reason = /hard close|closed/i.test(action.reason) ? "flatten" : "risk_halt";
        const failed = await this.trades.flattenAll(reason, action.reason);
        if (failed.length) this.log.error(`COULD NOT FLATTEN ${failed.join(", ")} on ${this.name}. Close manually in TopstepX.`);
      } else {
        this.risk.halt(action.reason, action.untilNextDay);
        this.log.warn(`Real-money trading halted on ${this.name}: ${action.reason}`);
      }
    }

    // Topstep's rules on news, exchange price limits and each market's own close.
    if (this.trades.openTrades().length > 0) {
      const exposures = this.trades.exposures(await this.brokerPositions());
      for (const r of this.risk.newsReductions(exposures, this.deps.tradables, newsFor)) {
        await this.close(r.symbol, "news_risk", r.reason);
      }
      for (const t of this.trades.openTrades()) {
        const instrument = this.deps.instruments.get(t.symbol);
        if (!instrument) continue;
        const closing = this.risk.marketClosing(now, instrument);
        if (closing) {
          await this.close(t.symbol, "flatten", closing);
          continue;
        }
        const limit = this.desk.priceLimit(instrument, priceOf(t.symbol));
        if (limit && !limit.ok) await this.close(t.symbol, "price_limit", limit.detail);
      }
    }
    this.desk.persist();
  }

  /** The start of a trading day. */
  newDay(now: number): void {
    if (!this.risk.rollover(now)) return;
    const s = this.risk.state;
    this.journal.upsertDaily(s.tradingDay, { startBalance: s.dayStartBalance, lossFloor: s.lossFloor });
    this.desk.persist();
  }

  /** The broker's balance is authoritative when nothing is open. */
  async syncBalance(): Promise<void> {
    const res = await this.deps.broker.account();
    this.brokerOk = res.ok;
    if (!res.ok) return;
    if (this.trades.openTrades().length === 0) {
      this.desk.sync(res.value.balance, true);
      this.desk.persist();
    }
  }

  async reconnect(): Promise<void> {
    if (!this.brokerOk) this.brokerOk = await this.desk.reconnect();
  }

  /** What the risk engine needs to judge a trade on this account. */
  async context(base: Omit<EntryContext, "exposures" | "account" | "priceLimit" | "mode">, instrument: InstrumentSpec, price: number | null): Promise<EntryContext> {
    return {
      ...base,
      mode: this.deps.broker.mode,
      exposures: this.trades.exposures(await this.brokerPositions(true)),
      account: { ok: this.ready, detail: this.desk.detail },
      priceLimit: this.desk.priceLimit(instrument, price),
    };
  }

  check(c: Candidate, instrument: InstrumentSpec, ctx: EntryContext): RiskDecision {
    return this.risk.checkEntry(c, instrument, ctx);
  }

  async open(args: OpenArgs): Promise<Result<TradeRow>> {
    const res = await this.trades.open(args);
    this.positionsAt = 0;
    this.desk.persist();
    return res;
  }

  async close(symbol: string, reason: ExitReason, why: string): Promise<void> {
    this.log.warn(`Closing ${symbol} on ${this.name}: ${why}`);
    const res = await this.trades.close(symbol, reason);
    if (!res.ok) {
      this.log.error(`COULD NOT CLOSE ${symbol} on ${this.name}. Close it by hand in TopstepX.`, { error: res.error });
    }
    this.risk.setUnrealized(this.trades.unrealized());
  }

  async tighten(symbol: string, distance: number): Promise<boolean> {
    try {
      return await this.trades.tighten(symbol, distance);
    } catch (e) {
      this.log.warn(`Could not tighten ${symbol} on ${this.name}`, { error: errorMessage(e) });
      return false;
    }
  }

  halt(reason: string): void {
    this.risk.halt(reason, false);
    this.desk.persist();
  }

  resume(): void {
    this.risk.resume();
    this.desk.persist();
  }

  flattenAll(reason: ExitReason, why: string): Promise<string[]> {
    return this.trades.flattenAll(reason, why);
  }

  persist(): void {
    this.desk.persist();
  }

  /** For the console: the account's numbers and what it holds. */
  view(now: number) {
    return {
      id: this.id,
      name: this.name,
      role: "real" as const,
      ready: this.ready,
      detail: this.desk.detail,
      account: this.risk.snapshot(now),
      positions: this.trades.openTrades().map((t) => ({ ...t, openR: this.trades.openR(t.symbol) })),
    };
  }
}
