/**
 * Live broker: TopstepX through the ProjectX Gateway API.
 *
 * Design rules for anything that touches real orders:
 *  - a position is never left without a protective stop resting at the broker.
 *    If the stop cannot be confirmed, the position is closed immediately.
 *  - the broker is the source of truth. Fills, P&L and fees are read back
 *    from the account, never assumed.
 *  - orders only ever originate from this process on this machine. Topstep
 *    prohibits placing orders from a VPS, VPN or remote server.
 */

import type {
  ApiResponse,
  CancelOrderResponse,
  ClosePositionResponse,
  ModifyOrderRequest,
  ModifyOrderResponse,
  Order,
  PlaceOrderRequest,
  PlaceOrderResponse,
  SearchAccountsResponse,
  SearchContractsResponse,
  SearchOpenOrdersResponse,
  SearchPositionsResponse,
  SearchTradesResponse,
  Trade,
} from "../clients/projectx";
import type { Clock } from "../core/clock";
import type { BracketMode } from "../core/config";
import { roundToTick } from "../core/instruments";
import type { ScopedLogger } from "../core/logger";
import {
  err,
  ok,
  type Bar,
  type ExitReason,
  type InstrumentSpec,
  type Result,
  type Side,
} from "../core/types";
import { resolveContracts } from "../market/contracts";
import { detectAccount } from "../topstep/rules";
import type {
  Broker,
  BrokerAccount,
  BrokerPosition,
  BrokerStatus,
  EntryFill,
  EntryRequest,
  ExitFill,
} from "./broker";

// Values from the ProjectX API reference
const TYPE_LIMIT = 1;
const TYPE_MARKET = 2;
const TYPE_STOP = 4;
const TYPE_TRAILING_STOP = 5;
const SIDE_BUY = 0;
const SIDE_SELL = 1;
const POSITION_LONG = 1;

/** The subset of the ProjectX client this broker uses; lets tests supply a fake. */
export interface ProjectXLike {
  authenticate(): Promise<ApiResponse<unknown>>;
  searchAccounts(onlyActive: boolean): Promise<ApiResponse<SearchAccountsResponse>>;
  searchContracts(text: string, live: boolean): Promise<ApiResponse<SearchContractsResponse>>;
  // Every call that touches an account names it. Nothing may fall back to
  // a default: another program may be trading another account on this login.
  searchPositions(accountId: number): Promise<ApiResponse<SearchPositionsResponse>>;
  searchOpenOrders(accountId: number): Promise<ApiResponse<SearchOpenOrdersResponse>>;
  searchTrades(start: string, end: string | undefined, accountId: number): Promise<ApiResponse<SearchTradesResponse>>;
  placeOrder(params: PlaceOrderRequest): Promise<ApiResponse<PlaceOrderResponse>>;
  modifyOrder(params: ModifyOrderRequest): Promise<ApiResponse<ModifyOrderResponse>>;
  cancelOrder(orderId: number, accountId: number): Promise<ApiResponse<CancelOrderResponse>>;
  closePosition(contractId: string, accountId: number): Promise<ApiResponse<ClosePositionResponse>>;
}

const NO_ACCOUNT = "No account is selected. Choose the account to trade on the dashboard.";
const notAllowed = (id: number | string) =>
  `Account ${id} is not on the list of accounts this engine may trade (TOPSTEP_ALLOWED_ACCOUNTS)`;

interface Tracked {
  symbol: string;
  contractId: string;
  side: Side;
  qty: number;
  entry: number;
  entryT: number;
  stop: number;
  target: number;
  tag: string;
  /** Set while the engine itself is closing the position */
  closing?: ExitReason;
}

export interface ProjectXBrokerOptions {
  accountId?: number;
  /**
   * The only accounts this broker will act on. Left out, any account on the
   * login may be selected, which is for tests.
   */
  allowedAccounts?: string[];
  bracketMode: BracketMode;
  /** How long to wait for a market order to show up as a position */
  fillTimeoutMs?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Unwrap a response whose body carries its own success flag. */
function check<T extends { success: boolean; errorMessage: string | null; errorCode: number }>(
  res: ApiResponse<T>,
  what: string
): Result<T> {
  if (!res.success || !res.data) return err(`${what}: ${res.error ?? "no response"}`);
  if (!res.data.success) {
    return err(
      `${what}: ${res.data.errorMessage ?? `rejected (code ${res.data.errorCode})`}`
    );
  }
  return ok(res.data);
}

export class ProjectXBroker implements Broker {
  readonly name = "topstepx";
  readonly mode = "live" as const;

  /** The one account this broker acts on */
  private acct: number | undefined;
  private readonly allowed: Set<string> | null;
  private accountName = "";
  private connected = false;
  private detail = "Not connected";
  private tracked = new Map<string, Tracked>();
  private contractToSymbol = new Map<string, string>();
  private prices = new Map<string, number>();
  /** Decided on first use when bracketMode is "auto" */
  private nativeBrackets: boolean | null;
  private readonly fillTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private client: ProjectXLike,
    private instruments: Map<string, InstrumentSpec>,
    private clock: Clock,
    private log: ScopedLogger,
    opts: ProjectXBrokerOptions
  ) {
    this.allowed = opts.allowedAccounts ? new Set(opts.allowedAccounts) : null;
    this.acct = opts.accountId !== undefined && this.permits(opts.accountId) ? opts.accountId : undefined;
    this.nativeBrackets =
      opts.bracketMode === "native" ? true : opts.bracketMode === "managed" ? false : null;
    this.fillTimeoutMs = opts.fillTimeoutMs ?? 8000;
    this.pollIntervalMs = opts.pollIntervalMs ?? 400;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  // -- account --------------------------------------------------------------

  get accountId(): string | null {
    return this.acct === undefined ? null : String(this.acct);
  }

  private permits(id: number | string): boolean {
    return this.allowed === null || this.allowed.has(String(id));
  }

  /**
   * The account to act on. Throws when none is selected, or when the one
   * selected is not on the allowed list: stopping is better than sending an
   * order to an account this engine was not given.
   */
  private id(): number {
    if (this.acct === undefined) throw new Error(NO_ACCOUNT);
    if (!this.permits(this.acct)) throw new Error(notAllowed(this.acct));
    return this.acct;
  }

  async selectAccount(id: string): Promise<Result<BrokerAccount>> {
    const next = Number(id);
    if (!Number.isInteger(next)) return err(`"${id}" is not an account id`);
    if (!this.permits(next)) return err(notAllowed(next));
    if (this.tracked.size > 0) {
      return err("A position is open. Close it before changing account.");
    }
    const previous = this.acct;
    this.acct = next;
    const res = await this.connect();
    if (!res.ok) {
      // Stay where we were rather than end up on no account at all.
      this.acct = previous;
      this.connected = false;
    }
    return res;
  }

  // -- connection -----------------------------------------------------------

  async connect(): Promise<Result<BrokerAccount>> {
    this.connected = false;
    const auth = await this.client.authenticate();
    if (!auth.success) {
      this.detail = `Login failed: ${auth.error ?? "unknown error"}${
        auth.errorCode !== undefined ? ` (code ${auth.errorCode})` : ""
      }`;
      return err(this.detail);
    }

    const accounts = check(await this.client.searchAccounts(true), "Account search");
    if (!accounts.ok) {
      this.detail = accounts.error;
      return accounts;
    }

    // Only accounts on the allowed list exist as far as this broker goes.
    const list = accounts.value.accounts.filter((a) => this.permits(a.id));
    // With more than one of them the engine never picks for itself.
    const chosen =
      this.acct !== undefined
        ? list.find((a) => a.id === this.acct)
        : list.length === 1
          ? list[0]
          : undefined;
    if (!chosen) {
      this.detail =
        this.acct !== undefined
          ? this.permits(this.acct)
            ? `Account ${this.acct} was not found among the active accounts`
            : notAllowed(this.acct)
          : list.length === 0
            ? "No active account on this login is on the list this engine may trade"
            : `${list.length} accounts may be traded. Choose one on the dashboard.`;
      return err(this.detail);
    }
    if (detectAccount(chosen.name).liveFunded) {
      this.detail = `Account "${chosen.name}" looks like a Live Funded account, which Topstep does not allow to trade through the API`;
      return err(this.detail);
    }
    if (!chosen.canTrade) {
      this.detail = `Account "${chosen.name}" is not enabled for trading`;
      return err(this.detail);
    }

    this.acct = chosen.id;
    this.accountName = chosen.name;

    const resolved = await this.resolveContracts();
    if (!resolved.ok) {
      this.detail = resolved.error;
      return resolved;
    }

    this.connected = true;
    this.detail = `Connected to ${chosen.name}`;
    return ok({
      id: String(chosen.id),
      name: chosen.name,
      balance: chosen.balance,
      canTrade: chosen.canTrade,
    });
  }

  /** Find the active contract for each instrument and adopt its tick specification. */
  async resolveContracts(): Promise<Result<void>> {
    const res = await resolveContracts(this.client, this.instruments);
    if (!res.ok) return res;
    this.contractToSymbol = res.value;
    return ok(undefined);
  }

  async account(): Promise<Result<BrokerAccount>> {
    if (this.acct === undefined) return err(NO_ACCOUNT);
    const res = check(await this.client.searchAccounts(true), "Account search");
    if (!res.ok) return res;
    const a = res.value.accounts.find((x) => x.id === this.acct);
    if (!a) return err(`Account ${this.acct} is no longer active`);
    return ok({ id: String(a.id), name: a.name, balance: a.balance, canTrade: a.canTrade });
  }

  async positions(): Promise<Result<BrokerPosition[]>> {
    if (this.acct === undefined) return err(NO_ACCOUNT);
    const res = check(await this.client.searchPositions(this.id()), "Position search");
    if (!res.ok) return res;
    return ok(
      res.value.positions
        .filter((p) => p.size > 0)
        .map((p) => ({
          symbol: this.contractToSymbol.get(p.contractId) ?? p.contractId,
          contractId: p.contractId,
          side: p.type === POSITION_LONG ? ("long" as const) : ("short" as const),
          qty: p.size,
          avgPrice: p.averagePrice,
        }))
    );
  }

  // -- orders ---------------------------------------------------------------

  private async openOrders(contractId: string): Promise<Result<Order[]>> {
    const res = check(await this.client.searchOpenOrders(this.id()), "Open order search");
    if (!res.ok) return res;
    return ok(res.value.orders.filter((o) => o.contractId === contractId));
  }

  private async cancelAll(contractId: string): Promise<void> {
    const orders = await this.openOrders(contractId);
    if (!orders.ok) {
      this.log.warn("Could not list orders to cancel", { contractId, error: orders.error });
      return;
    }
    for (const o of orders.value) {
      const res = await this.client.cancelOrder(o.id, this.id());
      if (!res.success || res.data?.success === false) {
        this.log.warn("Order cancel failed", { orderId: o.id, error: res.error });
      }
    }
  }

  private async waitForPosition(contractId: string): Promise<BrokerPosition | null> {
    const deadline = Date.now() + this.fillTimeoutMs;
    do {
      const res = await this.positions();
      if (res.ok) {
        const pos = res.value.find((p) => p.contractId === contractId);
        if (pos) return pos;
      }
      await this.sleep(this.pollIntervalMs);
    } while (Date.now() < deadline);
    return null;
  }

  /** Emergency exit: used whenever a position's protection cannot be confirmed. */
  private async bailOut(contractId: string, why: string): Promise<void> {
    this.log.error(`Closing position immediately: ${why}`, { contractId });
    await this.cancelAll(contractId);
    const res = await this.client.closePosition(contractId, this.id());
    if (!res.success || res.data?.success === false) {
      this.log.error("EMERGENCY CLOSE FAILED. Close this position by hand in TopstepX.", {
        contractId,
        error: res.error ?? res.data?.errorMessage,
      });
    }
    await this.cancelAll(contractId);
  }

  /**
   * Submit the entry. The three outcomes must be kept apart: a rejected order
   * can safely be retried another way, but an order whose fate is unknown
   * (a timeout, a dropped connection) may have been placed, and retrying it
   * could double the position.
   */
  private async submitEntry(
    req: EntryRequest,
    contractId: string,
    tag: string,
    brackets?: { stopTicks: number; targetTicks: number }
  ): Promise<
    | { state: "accepted"; orderId: number }
    | { state: "rejected"; error: string }
    | { state: "unknown"; error: string }
  > {
    const res = await this.client.placeOrder({
      accountId: this.id(),
      contractId,
      type: TYPE_MARKET,
      side: req.side === "long" ? SIDE_BUY : SIDE_SELL,
      size: req.qty,
      customTag: tag,
      stopLossBracket: brackets ? { ticks: brackets.stopTicks, type: TYPE_STOP } : null,
      takeProfitBracket: brackets ? { ticks: brackets.targetTicks, type: TYPE_LIMIT } : null,
    });

    if (!res.success || !res.data) {
      // 4xx means the server refused the request; anything else is uncertain.
      const refused = res.status !== undefined && res.status >= 400 && res.status < 500;
      return {
        state: refused ? "rejected" : "unknown",
        error: res.error ?? "no response",
      };
    }
    if (!res.data.success) {
      return {
        state: "rejected",
        error: res.data.errorMessage ?? `rejected (code ${res.data.errorCode})`,
      };
    }
    return { state: "accepted", orderId: res.data.orderId };
  }

  async enter(req: EntryRequest): Promise<Result<EntryFill>> {
    if (this.acct === undefined) return err(NO_ACCOUNT);
    if (!this.connected) return err("Broker is not connected");
    const spec = this.instruments.get(req.symbol);
    if (!spec?.contractId) return err(`No contract resolved for ${req.symbol}`);
    if (!Number.isInteger(req.qty) || req.qty < 1) return err(`Invalid quantity ${req.qty}`);
    if (this.tracked.has(req.symbol)) return err(`Already holding ${req.symbol}`);

    const contractId = spec.contractId;
    const dir = req.side === "long" ? 1 : -1;
    const stopTicks = Math.round(Math.abs(req.refPrice - req.stopPrice) / spec.tickSize);
    const targetTicks = Math.round(Math.abs(req.targetPrice - req.refPrice) / spec.tickSize);
    if (stopTicks < 1 || targetTicks < 1) return err("Stop or target is at the entry price");

    // The account must be flat in this contract before the engine trades it.
    const existing = await this.positions();
    if (!existing.ok) return existing;
    if (existing.value.some((p) => p.contractId === contractId)) {
      return err(`Account already has a position in ${req.symbol}`);
    }

    let usedNative = false;
    let uncertain = false;
    let orderId: number | null = null;
    let submitted = false;

    if (this.nativeBrackets !== false) {
      // Bracket ticks are signed from the fill: below for a long's stop, above for its target.
      const a = await this.submitEntry(req, contractId, req.tag, {
        stopTicks: -dir * stopTicks,
        targetTicks: dir * targetTicks,
      });
      if (a.state === "accepted") {
        usedNative = true;
        submitted = true;
        orderId = a.orderId;
        this.nativeBrackets = true;
      } else if (a.state === "unknown") {
        uncertain = true;
        submitted = true;
        this.log.warn("Entry order state is unknown; checking the account", { error: a.error });
      } else {
        if (this.nativeBrackets === true) return err(`Order: ${a.error}`);
        if (/bracket|tick|stop.?loss|take.?profit/i.test(a.error)) {
          this.log.warn(
            "Bracket orders were rejected; placing the stop and target as separate orders instead. Enable Auto OCO Brackets in TopstepX for broker-side protection.",
            { error: a.error }
          );
          this.nativeBrackets = false;
        }
      }
    }

    if (!submitted) {
      // The gateway keeps a tag even when it rejects the order that carried
      // it, so a second attempt needs a tag of its own.
      const b = await this.submitEntry(req, contractId, `${req.tag}-2`);
      if (b.state === "rejected") return err(`Order: ${b.error}`);
      if (b.state === "unknown") {
        uncertain = true;
        this.log.warn("Entry order state is unknown; checking the account", { error: b.error });
      } else {
        orderId = b.orderId;
      }
    }

    const position = await this.waitForPosition(contractId);
    if (!position) {
      // Make sure nothing is left working that could fill later, unprotected.
      await this.cancelAll(contractId);
      const late = await this.waitForPosition(contractId);
      if (late) await this.bailOut(contractId, "entry fill was not confirmed in time");
      return err(
        uncertain
          ? "Order could not be confirmed and no position appeared"
          : "Entry was not confirmed as filled"
      );
    }

    const fillPrice = position.avgPrice;
    const stopPrice = roundToTick(fillPrice - dir * stopTicks * spec.tickSize, spec.tickSize);
    const targetPrice = roundToTick(fillPrice + dir * targetTicks * spec.tickSize, spec.tickSize);
    const exitSide = req.side === "long" ? SIDE_SELL : SIDE_BUY;

    if (uncertain) {
      // Brackets may or may not have been attached. Look before adding more.
      const already = await this.verifyStop(contractId, req.side, fillPrice, 1500);
      usedNative = already.ok;
    }

    if (!usedNative) {
      const stop = check(
        await this.client.placeOrder({
          accountId: this.id(),
          contractId,
          type: TYPE_STOP,
          side: exitSide,
          size: position.qty,
          stopPrice,
          customTag: `${req.tag}-sl`,
        }),
        "Stop order"
      );
      if (!stop.ok) {
        await this.bailOut(contractId, `protective stop was rejected (${stop.error})`);
        return err(`Entered but could not place a stop, so the position was closed: ${stop.error}`);
      }
      const target = check(
        await this.client.placeOrder({
          accountId: this.id(),
          contractId,
          type: TYPE_LIMIT,
          side: exitSide,
          size: position.qty,
          limitPrice: targetPrice,
          customTag: `${req.tag}-tp`,
        }),
        "Target order"
      );
      if (!target.ok) {
        // The stop protects the position; the engine's own exits cover the target.
        this.log.warn("Target order was rejected; the position is protected by its stop", {
          error: target.error,
        });
      }
    }

    // Never trust that protection exists: read it back.
    const verified = await this.verifyStop(contractId, req.side, fillPrice);
    if (!verified.ok) {
      await this.bailOut(contractId, verified.error);
      return err(`Entered but the stop could not be verified, so the position was closed: ${verified.error}`);
    }

    this.tracked.set(req.symbol, {
      symbol: req.symbol,
      contractId,
      side: req.side,
      qty: position.qty,
      entry: fillPrice,
      entryT: this.clock.now(),
      stop: verified.value,
      target: targetPrice,
      tag: req.tag,
    });

    return ok({
      price: fillPrice,
      t: this.clock.now(),
      stopPrice: verified.value,
      targetPrice,
      refs: { entryOrderId: orderId, tag: req.tag, nativeBrackets: usedNative },
    });
  }

  /** Confirm a stop order rests on the protective side of the fill. Returns its price. */
  private async verifyStop(
    contractId: string,
    side: Side,
    fillPrice: number,
    timeoutMs = this.fillTimeoutMs
  ): Promise<Result<number>> {
    const exitSide = side === "long" ? SIDE_SELL : SIDE_BUY;
    const deadline = Date.now() + timeoutMs;
    let lastError = "no stop order found";

    do {
      const orders = await this.openOrders(contractId);
      if (orders.ok) {
        const stop = orders.value.find(
          (o) =>
            (o.type === TYPE_STOP || o.type === TYPE_TRAILING_STOP) &&
            o.side === exitSide &&
            o.stopPrice !== null
        );
        if (stop && stop.stopPrice !== null) {
          const protective =
            side === "long" ? stop.stopPrice < fillPrice : stop.stopPrice > fillPrice;
          if (protective) return ok(stop.stopPrice);
          return err(
            `stop at ${stop.stopPrice} is on the wrong side of the ${fillPrice} fill`
          );
        }
      } else {
        lastError = orders.error;
      }
      await this.sleep(this.pollIntervalMs);
    } while (Date.now() < deadline);

    return err(lastError);
  }

  async moveStop(symbol: string, stopPrice: number): Promise<Result<void>> {
    const t = this.tracked.get(symbol);
    if (!t) return err(`No position in ${symbol}`);
    const spec = this.instruments.get(symbol) as InstrumentSpec;
    const price = roundToTick(stopPrice, spec.tickSize);

    const orders = await this.openOrders(t.contractId);
    if (!orders.ok) return orders;
    const stop = orders.value.find(
      (o) => o.type === TYPE_STOP || o.type === TYPE_TRAILING_STOP
    );
    if (!stop) return err(`No resting stop order found for ${symbol}`);

    const res = check(
      await this.client.modifyOrder({
        accountId: this.id(),
        orderId: stop.id,
        stopPrice: price,
      }),
      "Stop change"
    );
    if (!res.ok) return res;
    t.stop = price;
    return ok(undefined);
  }

  // -- exits ----------------------------------------------------------------

  /** Read the realized result of a closed position back from the account. */
  private async realized(t: Tracked): Promise<{ price: number; pnl: number; fees: number; t: number } | null> {
    const since = new Date(t.entryT - 60_000).toISOString();
    const res = check(
      await this.client.searchTrades(since, undefined, this.id()),
      "Trade search"
    );
    if (!res.ok) {
      this.log.warn("Could not read fills for a closed position", { error: res.error });
      return null;
    }

    const fills = res.value.trades.filter(
      (f: Trade) => f.contractId === t.contractId && !f.voided
    );
    const closing = fills.filter((f) => f.profitAndLoss !== null);
    if (closing.length === 0) return null;

    const qty = closing.reduce((a, f) => a + f.size, 0);
    const gross = closing.reduce((a, f) => a + (f.profitAndLoss ?? 0), 0);
    // The gateway's fills under-report fees. On 2026-09-29 a round trip in
    // one MNQ showed $0.72 on its fills while the balance fell $1.22 more
    // than the gross, the instrument's full fee. Never count less than that.
    const spec = this.instruments.get(t.symbol) as InstrumentSpec;
    const reported = fills.reduce((a, f) => a + f.fees, 0);
    const fees = Math.max(reported, spec.feeRoundTurn * t.qty);
    const price = closing.reduce((a, f) => a + f.price * f.size, 0) / Math.max(qty, 1);
    const last = closing.reduce((a, f) => Math.max(a, Date.parse(f.creationTimestamp)), 0);

    return {
      price,
      pnl: gross - fees,
      fees,
      t: Number.isFinite(last) && last > 0 ? last : this.clock.now(),
    };
  }

  private estimate(t: Tracked, price: number): { pnl: number; fees: number } {
    const spec = this.instruments.get(t.symbol) as InstrumentSpec;
    const dir = t.side === "long" ? 1 : -1;
    const fees = spec.feeRoundTurn * t.qty;
    const pnl = (((price - t.entry) * dir) / spec.tickSize) * spec.tickValue * t.qty - fees;
    return { pnl, fees };
  }

  private inferReason(t: Tracked, price: number): ExitReason {
    if (t.closing) return t.closing;
    return Math.abs(price - t.stop) <= Math.abs(price - t.target) ? "stop" : "target";
  }

  private async finalize(t: Tracked): Promise<ExitFill> {
    // The opposite bracket leg may still be working; it must not open a new position.
    await this.cancelAll(t.contractId);
    this.tracked.delete(t.symbol);

    const actual = await this.realized(t);
    if (actual) {
      return {
        symbol: t.symbol,
        price: actual.price,
        t: actual.t,
        reason: this.inferReason(t, actual.price),
        qty: t.qty,
        pnl: actual.pnl,
        fees: actual.fees,
      };
    }

    const price = this.prices.get(t.symbol) ?? t.stop;
    const est = this.estimate(t, price);
    this.log.warn("Using an estimated result; fills could not be read back", {
      symbol: t.symbol,
    });
    return {
      symbol: t.symbol,
      price,
      t: this.clock.now(),
      reason: this.inferReason(t, price),
      qty: t.qty,
      ...est,
    };
  }

  async close(symbol: string, reason: ExitReason): Promise<Result<ExitFill>> {
    if (this.acct === undefined) return err(NO_ACCOUNT);
    const t = this.tracked.get(symbol);
    if (!t) return err(`No position in ${symbol}`);
    t.closing = reason;

    await this.cancelAll(t.contractId);
    const res = check(
      await this.client.closePosition(t.contractId, this.id()),
      "Close position"
    );
    if (!res.ok) {
      t.closing = undefined;
      return res;
    }

    // Wait for the account to show flat before reading fills back.
    const deadline = Date.now() + this.fillTimeoutMs;
    do {
      const pos = await this.positions();
      if (pos.ok && !pos.value.some((p) => p.contractId === t.contractId)) break;
      await this.sleep(this.pollIntervalMs);
    } while (Date.now() < deadline);

    return ok(await this.finalize(t));
  }

  async pollExits(): Promise<ExitFill[]> {
    if (this.tracked.size === 0) return [];
    const pos = await this.positions();
    if (!pos.ok) {
      // Not knowing is not the same as flat: report nothing and try again.
      this.log.warn("Position poll failed", { error: pos.error });
      return [];
    }

    const open = new Set(pos.value.map((p) => p.contractId));
    const exits: ExitFill[] = [];
    for (const t of [...this.tracked.values()]) {
      if (t.closing || open.has(t.contractId)) continue;
      exits.push(await this.finalize(t));
    }
    return exits;
  }

  /** Re-adopt a position the engine opened before a restart. */
  adopt(t: {
    symbol: string;
    side: Side;
    qty: number;
    entry: number;
    entryT: number;
    stop: number;
    target: number;
    tag: string;
  }): Result<void> {
    const spec = this.instruments.get(t.symbol);
    if (!spec?.contractId) return err(`No contract resolved for ${t.symbol}`);
    this.tracked.set(t.symbol, { ...t, contractId: spec.contractId });
    return ok(undefined);
  }

  // -- prices ---------------------------------------------------------------

  lastPrice(symbol: string): number | null {
    return this.prices.get(symbol) ?? null;
  }

  onPrice(symbol: string, price: number): void {
    if (Number.isFinite(price) && price > 0) this.prices.set(symbol, price);
  }

  onBar(symbol: string, bar: Bar): void {
    this.prices.set(symbol, bar.c);
  }

  status(): BrokerStatus {
    return {
      connected: this.connected,
      detail: this.accountName ? `${this.detail}` : this.detail,
    };
  }
}
