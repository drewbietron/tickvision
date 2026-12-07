/**
 * A simulated Topstep gateway for tests: it accepts orders, fills market
 * orders at once, rests stops and targets, and can be told to misbehave in
 * the ways the real one has been seen to.
 */

import type { ApiResponse, Order, PlaceOrderRequest, Position, Trade } from "../clients/projectx";
import type { ProjectXLike } from "./projectxBroker";

export type Behavior = {
  /** Account rejects bracket orders, as with Position Brackets */
  rejectBrackets?: boolean;
  /** Broker attaches brackets with the sign inverted */
  invertBrackets?: boolean;
  rejectStops?: boolean;
  rejectTargets?: boolean;
  rejectAll?: string;
  /** The entry request times out. `true`: but the order was placed. `false`: and it was not. */
  entryTimesOut?: "placed" | "lost";
  /** Market orders are accepted but never fill */
  neverFills?: boolean;
  closeFails?: boolean;
  fillPrice?: number;
  /** Fee reported on each fill, per contract. The real gateway reports less than it charges. */
  feePerFill?: number;
};

const okBody = { success: true, errorCode: 0, errorMessage: null };
const fail = (msg: string) => ({ success: false, errorCode: 2, errorMessage: msg });
const resp = <T>(data: T): ApiResponse<T> => ({ success: true, data, status: 200 });

export class FakeExchange implements ProjectXLike {
  behavior: Behavior = {};
  accounts = [{ id: 7, name: "50KTC-V2-12345-678", balance: 50_000, canTrade: true, isVisible: true }];
  positions: Position[] = [];
  orders: Order[] = [];
  trades: Trade[] = [];
  placed: (Omit<PlaceOrderRequest, "accountId"> & { accountId?: number })[] = [];
  cancelled: number[] = [];
  loginOk = true;
  usedTags = new Set<string>();
  private nextId = 100;

  constructor(private now = Date.parse("2026-09-29T15:00:00Z")) {}

  async authenticate() {
    return this.loginOk
      ? { success: true, data: {} }
      : { success: false, error: "Authentication failed", errorCode: 3 };
  }

  async searchAccounts() {
    return resp({ accounts: this.accounts, ...okBody });
  }

  async searchContracts(text: string) {
    const all = [
      { id: "CON.F.US.MNQ.Z26", name: "MNQZ6", description: "", tickSize: 0.25, tickValue: 0.5, activeContract: true },
      { id: "CON.F.US.MNQ.H27", name: "MNQH7", description: "", tickSize: 0.25, tickValue: 0.5, activeContract: false },
      { id: "CON.F.US.ENQ.Z26", name: "NQZ6", description: "", tickSize: 0.25, tickValue: 5, activeContract: true },
      { id: "CON.F.US.MGC.Z26", name: "MGCZ6", description: "", tickSize: 0.1, tickValue: 1, activeContract: true },
    ];
    // like the real API, a search for "NQ" also returns MNQ
    return resp({ contracts: all.filter((c) => c.name.includes(text)), ...okBody });
  }

  async searchPositions() {
    return resp({ positions: [...this.positions], ...okBody });
  }

  async searchOpenOrders() {
    return resp({ orders: [...this.orders], ...okBody });
  }

  async searchTrades() {
    return resp({ trades: [...this.trades], ...okBody });
  }

  private rest(contractId: string, type: number, side: number, size: number, price: number): Order {
    const o: Order = {
      id: this.nextId++,
      accountId: 7,
      contractId,
      creationTimestamp: new Date(this.now).toISOString(),
      updateTimestamp: null,
      status: 1,
      type,
      side,
      size,
      limitPrice: type === 1 ? price : null,
      stopPrice: type === 4 ? price : null,
    };
    this.orders.push(o);
    return o;
  }

  private fill(p: Omit<PlaceOrderRequest, "accountId">) {
    const price = this.behavior.fillPrice ?? 20000.5;
    this.positions.push({
      id: this.nextId++,
      accountId: 7,
      contractId: p.contractId,
      creationTimestamp: new Date(this.now).toISOString(),
      type: p.side === 0 ? 1 : 2,
      size: p.size,
      averagePrice: price,
    });
    this.trades.push(this.trade(p.contractId, price, p.side, p.size, null));

    if (p.stopLossBracket && p.takeProfitBracket) {
      const flip = this.behavior.invertBrackets ? -1 : 1;
      const exitSide = p.side === 0 ? 1 : 0;
      this.rest(p.contractId, 4, exitSide, p.size, price + flip * p.stopLossBracket.ticks * 0.25);
      this.rest(p.contractId, 1, exitSide, p.size, price + flip * p.takeProfitBracket.ticks * 0.25);
    }
  }

  trade(contractId: string, price: number, side: number, size: number, pnl: number | null): Trade {
    return {
      id: this.nextId++,
      accountId: 7,
      contractId,
      creationTimestamp: new Date(this.now + 1000).toISOString(),
      price,
      profitAndLoss: pnl,
      fees: (this.behavior.feePerFill ?? 0.61) * size,
      side,
      size,
      voided: false,
      orderId: 1,
    };
  }

  async placeOrder(p: Omit<PlaceOrderRequest, "accountId"> & { accountId?: number }) {
    this.placed.push(p);
    const b = this.behavior;
    // Seen on the real gateway 2026-09-29: a tag is taken by the first order
    // that carries it, whether or not that order is accepted.
    if (p.customTag) {
      if (this.usedTags.has(p.customTag)) {
        return resp({
          orderId: 0,
          ...fail("Specified custom tag is already in use: custom tag should be unique per account"),
        });
      }
      this.usedTags.add(p.customTag);
    }
    if (b.rejectAll) return resp({ orderId: 0, ...fail(b.rejectAll) });

    if (p.type === 2) {
      const hasBrackets = Boolean(p.stopLossBracket || p.takeProfitBracket);
      if (hasBrackets && b.rejectBrackets) {
        return resp({
          orderId: 0,
          ...fail("Brackets cannot be used with Position Brackets. You must enable Auto OCO Brackets."),
        });
      }
      if (b.entryTimesOut) {
        if (b.entryTimesOut === "placed") this.fill(p);
        return { success: false, error: "ProjectX API Error: The operation was aborted" };
      }
      if (!b.neverFills) this.fill(p);
      return resp({ orderId: this.nextId++, ...okBody });
    }

    if (p.type === 4) {
      if (b.rejectStops) return resp({ orderId: 0, ...fail("Invalid stop price") });
      return resp({ orderId: this.rest(p.contractId, 4, p.side, p.size, p.stopPrice!).id, ...okBody });
    }
    if (b.rejectTargets) return resp({ orderId: 0, ...fail("Invalid limit price") });
    return resp({ orderId: this.rest(p.contractId, 1, p.side, p.size, p.limitPrice!).id, ...okBody });
  }

  async modifyOrder(p: { orderId: number; stopPrice?: number | null }) {
    const o = this.orders.find((x) => x.id === p.orderId);
    if (!o) return resp(fail("Order not found"));
    if (p.stopPrice != null) o.stopPrice = p.stopPrice;
    return resp(okBody);
  }

  async cancelOrder(orderId: number) {
    this.cancelled.push(orderId);
    this.orders = this.orders.filter((o) => o.id !== orderId);
    return resp(okBody);
  }

  async closePosition(contractId: string) {
    if (this.behavior.closeFails) return resp(fail("Market closed"));
    const pos = this.positions.find((p) => p.contractId === contractId);
    if (pos) this.exit(contractId, 20010, pos);
    return resp(okBody);
  }

  /** Simulate the broker closing a position at a price. */
  exit(contractId: string, price: number, pos = this.positions.find((p) => p.contractId === contractId)!) {
    const dir = pos.type === 1 ? 1 : -1;
    const gross = ((price - pos.averagePrice) * dir) / 0.25 * 0.5 * pos.size;
    this.trades.push(this.trade(contractId, price, pos.type === 1 ? 1 : 0, pos.size, gross));
    this.positions = this.positions.filter((p) => p !== pos);
  }
}
