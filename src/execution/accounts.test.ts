/**
 * One login, several accounts. Another program may be trading one of them.
 * These tests hold the engine to the account it was given.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import type { Order, PlaceOrderRequest, Position, Trade } from "../clients/projectx";
import { SimClock } from "../core/clock";
import { contractSpec, getInstrument } from "../core/instruments";
import { Logger } from "../core/logger";
import type { InstrumentSpec } from "../core/types";
import { describeAccount, TopstepDirectory } from "./accounts";
import type { EntryRequest } from "./broker";
import { ProjectXBroker, type ProjectXLike } from "./projectxBroker";

const NOW = Date.parse("2026-09-29T15:00:00Z");
const MINE = 7;
const THEIRS = 9;
const PRACTICE = 11;
const MNQ = "CON.F.US.MNQ.Z26";

const okBody = { success: true, errorCode: 0, errorMessage: null };
const resp = <T>(data: T) => ({ success: true, data });
const fail = (errorMessage: string) => ({ success: false, errorCode: 2, errorMessage });

interface Call {
  what: string;
  accountId: number | undefined;
}

/** An exchange with a separate book for each account, which records who was asked about what. */
class Exchange implements ProjectXLike {
  accounts = [
    { id: MINE, name: "50KTC-V2-11111-001", balance: 50_000, canTrade: true, isVisible: true },
    { id: THEIRS, name: "50KTC-V2-22222-002", balance: 51_200, canTrade: true, isVisible: true },
    { id: PRACTICE, name: "PRAC-V2-33333", balance: 150_000, canTrade: true, isVisible: true },
  ];
  positions: Position[] = [];
  orders: Order[] = [];
  trades: Trade[] = [];
  calls: Call[] = [];
  contractLookups: string[] = [];
  private nextId = 100;

  private note(what: string, accountId: number | undefined) {
    this.calls.push({ what, accountId });
    // The real API would act on a default. Here that is an error, so a test
    // fails loudly if an account is ever left out.
    if (accountId === undefined) throw new Error(`${what} was called without an account`);
  }

  /** Give an account a position with a resting stop and target, as another program would. */
  seed(accountId: number, contractId: string, side: "long" | "short", size: number, price = 20_000) {
    this.positions.push({
      id: this.nextId++,
      accountId,
      contractId,
      creationTimestamp: new Date(NOW).toISOString(),
      type: side === "long" ? 1 : 2,
      size,
      averagePrice: price,
    });
    const exit = side === "long" ? 1 : 0;
    const dir = side === "long" ? 1 : -1;
    this.rest(accountId, contractId, 4, exit, size, price - dir * 20);
    this.rest(accountId, contractId, 1, exit, size, price + dir * 40);
  }

  private rest(accountId: number, contractId: string, type: number, side: number, size: number, price: number) {
    const o: Order = {
      id: this.nextId++,
      accountId,
      contractId,
      creationTimestamp: new Date(NOW).toISOString(),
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

  async authenticate() {
    return { success: true, data: {} };
  }

  async searchAccounts() {
    return resp({ accounts: this.accounts, ...okBody });
  }

  async searchContracts(text: string) {
    const all = [
      { id: MNQ, name: "MNQZ6", description: "", tickSize: 0.25, tickValue: 0.5, activeContract: true },
      { id: "CON.F.US.ENQ.Z26", name: "NQZ6", description: "", tickSize: 0.25, tickValue: 5, activeContract: true },
      { id: "CON.F.US.MGC.Z26", name: "MGCZ6", description: "", tickSize: 0.1, tickValue: 1, activeContract: true },
    ];
    return resp({ contracts: all.filter((c) => c.name.includes(text)), ...okBody });
  }

  async searchContractById(contractId: string) {
    this.contractLookups.push(contractId);
    const names: Record<string, string> = {
      "CON.F.US.ENQ.Z26": "NQZ6",
      "CON.F.US.EP.Z26": "ESZ6",
      "CON.F.US.CLE.X26": "CLX6",
    };
    const name = names[contractId];
    return name
      ? resp({ contract: { id: contractId, name }, contracts: [], ...okBody })
      : resp({ contracts: [], ...fail("Contract not found") });
  }

  async searchPositions(accountId: number) {
    this.note("searchPositions", accountId);
    return resp({ positions: this.positions.filter((p) => p.accountId === accountId), ...okBody });
  }

  async searchOpenOrders(accountId: number) {
    this.note("searchOpenOrders", accountId);
    return resp({ orders: this.orders.filter((o) => o.accountId === accountId), ...okBody });
  }

  async searchTrades(_start: string, _end: string | undefined, accountId: number) {
    this.note("searchTrades", accountId);
    return resp({ trades: this.trades.filter((t) => t.accountId === accountId), ...okBody });
  }

  async placeOrder(p: PlaceOrderRequest) {
    this.note("placeOrder", p.accountId);
    if (p.type === 2) {
      const price = 20_000.5;
      this.positions.push({
        id: this.nextId++,
        accountId: p.accountId,
        contractId: p.contractId,
        creationTimestamp: new Date(NOW).toISOString(),
        type: p.side === 0 ? 1 : 2,
        size: p.size,
        averagePrice: price,
      });
      this.trades.push(this.trade(p.accountId, p.contractId, price, p.side, p.size, null));
      if (p.stopLossBracket && p.takeProfitBracket) {
        const exit = p.side === 0 ? 1 : 0;
        this.rest(p.accountId, p.contractId, 4, exit, p.size, price + p.stopLossBracket.ticks * 0.25);
        this.rest(p.accountId, p.contractId, 1, exit, p.size, price + p.takeProfitBracket.ticks * 0.25);
      }
      return resp({ orderId: this.nextId++, ...okBody });
    }
    const price = (p.type === 4 ? p.stopPrice : p.limitPrice) as number;
    return resp({
      orderId: this.rest(p.accountId, p.contractId, p.type, p.side, p.size, price).id,
      ...okBody,
    });
  }

  private trade(accountId: number, contractId: string, price: number, side: number, size: number, pnl: number | null): Trade {
    return {
      id: this.nextId++,
      accountId,
      contractId,
      creationTimestamp: new Date(NOW + 1000).toISOString(),
      price,
      profitAndLoss: pnl,
      fees: 0.61 * size,
      side,
      size,
      voided: false,
      orderId: 1,
    };
  }

  async modifyOrder(p: { accountId: number; orderId: number; stopPrice?: number | null }) {
    this.note("modifyOrder", p.accountId);
    const o = this.orders.find((x) => x.id === p.orderId && x.accountId === p.accountId);
    if (!o) return resp(fail("Order not found"));
    if (p.stopPrice != null) o.stopPrice = p.stopPrice;
    return resp(okBody);
  }

  async cancelOrder(orderId: number, accountId: number) {
    this.note("cancelOrder", accountId);
    this.orders = this.orders.filter((o) => !(o.id === orderId && o.accountId === accountId));
    return resp(okBody);
  }

  async closePosition(contractId: string, accountId: number) {
    this.note("closePosition", accountId);
    const pos = this.positions.find((p) => p.contractId === contractId && p.accountId === accountId);
    if (pos) {
      const dir = pos.type === 1 ? 1 : -1;
      const gross = ((20_010 - pos.averagePrice) * dir) / 0.25 * 0.5 * pos.size;
      this.trades.push(this.trade(accountId, contractId, 20_010, pos.type === 1 ? 1 : 0, pos.size, gross));
      this.positions = this.positions.filter((p) => p !== pos);
    }
    return resp(okBody);
  }

  of(accountId: number) {
    return {
      positions: this.positions.filter((p) => p.accountId === accountId),
      orders: this.orders.filter((o) => o.accountId === accountId),
    };
  }
}

const entry = (over: Partial<EntryRequest> = {}): EntryRequest => ({
  symbol: "MNQ",
  side: "long",
  qty: 2,
  refPrice: 20_000,
  stopPrice: 19_980,
  targetPrice: 20_040,
  tag: "mai-1",
  ...over,
});

describe("trading one account of several", () => {
  let fx: Exchange;
  let broker: ProjectXBroker;
  const log = new Logger(new SimClock(NOW), "error", true).scope("broker");

  const make = (accountId?: number, allowedAccounts?: string[]) =>
    new ProjectXBroker(
      fx,
      new Map<string, InstrumentSpec>([
        ["MNQ", contractSpec("MNQ")],
        ["MGC", contractSpec("MGC")],
      ]),
      new SimClock(NOW),
      log,
      {
        accountId,
        allowedAccounts,
        bracketMode: "auto",
        fillTimeoutMs: 40,
        pollIntervalMs: 1,
        sleep: () => new Promise((r) => setTimeout(r, 1)),
      }
    );

  beforeEach(() => {
    fx = new Exchange();
    // The other program is already in the same contract, with its own orders resting.
    fx.seed(THEIRS, MNQ, "short", 3);
    broker = make();
  });

  it("does not pick an account for itself", async () => {
    const r = await broker.connect();
    expect(r.ok).toBe(false);
    expect(broker.accountId).toBeNull();
  });

  it("will not send an order with no account selected", async () => {
    await broker.connect();
    const r = await broker.enter(entry());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/No account is selected/);
    expect(fx.calls).toEqual([]);
    expect(fx.of(THEIRS).positions).toHaveLength(1);
  });

  it("names its account on every request, through a whole trade", async () => {
    expect((await broker.selectAccount(String(MINE))).ok).toBe(true);
    expect((await broker.enter(entry())).ok).toBe(true);
    expect((await broker.moveStop("MNQ", 19_990)).ok).toBe(true);
    expect((await broker.close("MNQ", "manual")).ok).toBe(true);
    await broker.pollExits();

    expect(fx.calls.length).toBeGreaterThan(8);
    expect([...new Set(fx.calls.map((c) => c.what))].sort()).toEqual([
      "cancelOrder",
      "closePosition",
      "modifyOrder",
      "placeOrder",
      "searchOpenOrders",
      "searchPositions",
      "searchTrades",
    ]);
    expect(fx.calls.filter((c) => c.accountId !== MINE)).toEqual([]);
  });

  it("leaves the other account's position and orders exactly as they were", async () => {
    const before = JSON.stringify(fx.of(THEIRS));
    await broker.selectAccount(String(MINE));
    await broker.enter(entry());
    await broker.moveStop("MNQ", 19_990);
    // Closing cancels what is resting in this contract. Only this account's.
    await broker.close("MNQ", "manual");

    expect(JSON.stringify(fx.of(THEIRS))).toBe(before);
    expect(fx.of(MINE)).toEqual({ positions: [], orders: [] });
  });

  it("does not take the other account's position for its own", async () => {
    await broker.selectAccount(String(MINE));
    const held = await broker.positions();
    expect(held.ok && held.value).toEqual([]);
    // Nothing to close here, even though the other account holds this contract
    const r = await broker.close("MNQ", "manual");
    expect(r.ok).toBe(false);
    expect(fx.of(THEIRS).positions).toHaveLength(1);
  });

  it("will not change account while it holds a position", async () => {
    await broker.selectAccount(String(MINE));
    await broker.enter(entry());
    const r = await broker.selectAccount(String(THEIRS));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Close it before changing account/);
    expect(broker.accountId).toBe(String(MINE));
  });

  it("stays where it was when the account asked for cannot be used", async () => {
    await broker.selectAccount(String(MINE));
    const gone = await broker.selectAccount("4242");
    expect(gone.ok).toBe(false);
    expect(broker.accountId).toBe(String(MINE));

    fx.accounts.push({ id: 15, name: "LIVE-FUNDED-150K", balance: 30_000, canTrade: true, isVisible: true });
    const live = await broker.selectAccount("15");
    expect(live.ok).toBe(false);
    if (!live.ok) expect(live.error).toMatch(/Live Funded/);
    expect(broker.accountId).toBe(String(MINE));
  });

  it("moves to another account when asked, and then acts only there", async () => {
    await broker.selectAccount(String(MINE));
    fx.accounts.push({ id: 21, name: "EXPRESS-V2-50K-21", balance: 0, canTrade: true, isVisible: true });
    expect((await broker.selectAccount("21")).ok).toBe(true);
    fx.calls = [];
    await broker.enter(entry());
    expect(fx.calls.length).toBeGreaterThan(0);
    expect(fx.calls.every((c) => c.accountId === 21)).toBe(true);
    expect(fx.of(MINE)).toEqual({ positions: [], orders: [] });
  });
});

describe("the list of accounts the broker may act on", () => {
  let fx: Exchange;
  const log = new Logger(new SimClock(NOW), "error", true).scope("broker");
  const make = (allowedAccounts: string[], accountId?: number) =>
    new ProjectXBroker(
      fx,
      new Map<string, InstrumentSpec>([["MNQ", contractSpec("MNQ")]]),
      new SimClock(NOW),
      log,
      {
        accountId,
        allowedAccounts,
        bracketMode: "auto",
        fillTimeoutMs: 40,
        pollIntervalMs: 1,
        sleep: () => new Promise((r) => setTimeout(r, 1)),
      }
    );

  beforeEach(() => {
    fx = new Exchange();
    fx.seed(THEIRS, MNQ, "short", 3);
  });

  it("refuses an account that is not on the list, without a request reaching it", async () => {
    const broker = make([String(MINE)]);
    const r = await broker.selectAccount(String(THEIRS));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Account 9 is not on the list of accounts this engine may trade/);
    expect(broker.accountId).toBeNull();
    expect(fx.calls).toEqual([]);
  });

  it("takes the one account on the list when it connects, however many the login holds", async () => {
    const broker = make([String(MINE)]);
    const r = await broker.connect();
    expect(r.ok && r.value.id).toBe(String(MINE));
  });

  it("asks which, when more than one on the list is on the login", async () => {
    const broker = make([String(MINE), String(THEIRS)]);
    const r = await broker.connect();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/2 accounts may be traded. Choose one on the dashboard/);
  });

  it("finds nothing to trade with an empty list", async () => {
    const broker = make([]);
    const r = await broker.connect();
    expect(r.ok).toBe(false);
    expect((await broker.enter(entry())).ok).toBe(false);
    expect(fx.calls).toEqual([]);
  });

  it("will not start on a configured account that is not on the list", async () => {
    const broker = make([String(MINE)], THEIRS);
    expect(broker.accountId).toBeNull();
    const r = await broker.connect();
    expect(r.ok && r.value.id).toBe(String(MINE));
  });

  it("keeps every request of a whole trade to the account on the list", async () => {
    const broker = make([String(MINE)]);
    const before = JSON.stringify(fx.of(THEIRS));
    await broker.connect();
    expect((await broker.enter(entry())).ok).toBe(true);
    expect((await broker.close("MNQ", "manual")).ok).toBe(true);
    expect(fx.calls.length).toBeGreaterThan(4);
    expect(fx.calls.filter((c) => c.accountId !== MINE)).toEqual([]);
    expect(JSON.stringify(fx.of(THEIRS))).toBe(before);
  });
});

describe("reading the other accounts", () => {
  let fx: Exchange;
  let directory: TopstepDirectory;

  beforeEach(() => {
    fx = new Exchange();
    directory = new TopstepDirectory(fx, new Map([[MNQ, "MNQ"]]));
  });

  it("lists every account, with what its name says about it", async () => {
    const r = await directory.list();
    expect(r.ok && r.value.map((a) => [a.id, a.type, a.size])).toEqual([
      ["7", "combine", 50_000],
      ["9", "combine", 50_000],
      ["11", "practice", undefined],
    ]);
  });

  it("recognizes a Live Funded account, which cannot be traded through the API", () => {
    expect(describeAccount({ id: 1, name: "LIVE-150K-1", balance: 0, canTrade: true }).liveFunded).toBe(true);
    expect(describeAccount({ id: 1, name: "50KTC-V2-1", balance: 0, canTrade: true }).liveFunded).toBe(false);
  });

  it("reports what the other accounts hold, and not the one in use", async () => {
    fx.seed(MINE, MNQ, "long", 1);
    fx.seed(THEIRS, MNQ, "short", 3);
    const r = await directory.positionsElsewhere(String(MINE));
    expect(r.ok && r.value).toEqual([
      { accountName: "50KTC-V2-22222-002", root: "MNQ", side: "short", size: 3 },
    ]);
    expect(fx.calls.map((c) => c.accountId)).toEqual([THEIRS]);
  });

  it("leaves practice accounts out, which Topstep does not count", async () => {
    fx.seed(PRACTICE, MNQ, "short", 5);
    const r = await directory.positionsElsewhere(String(MINE));
    expect(r.ok && r.value).toEqual([]);
    expect(fx.calls.some((c) => c.accountId === PRACTICE)).toBe(false);
  });

  it("names a product the engine does not trade by looking the contract up, once", async () => {
    fx.seed(THEIRS, "CON.F.US.EP.Z26", "long", 1);
    const first = await directory.positionsElsewhere(String(MINE));
    expect(first.ok && first.value.map((p) => p.root)).toEqual(["ES"]);
    await directory.positionsElsewhere(String(MINE));
    expect(fx.contractLookups).toEqual(["CON.F.US.EP.Z26"]);
  });

  it("fails rather than guess when it cannot tell what a position is in", async () => {
    fx.seed(THEIRS, "CON.F.US.ZZZ.Z26", "long", 1);
    const r = await directory.positionsElsewhere(String(MINE));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Could not identify CON.F.US.ZZZ.Z26, held in 50KTC-V2-22222-002/);
  });

  it("fails when an account's positions cannot be read", async () => {
    fx.searchPositions = async () => ({ success: false, error: "timeout" }) as never;
    const r = await directory.positionsElsewhere(String(MINE));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Could not read the positions of 50KTC-V2-22222-002/);
  });

  it("only ever reads", async () => {
    fx.seed(THEIRS, MNQ, "short", 3);
    const before = JSON.stringify([fx.positions, fx.orders]);
    await directory.list();
    await directory.positionsElsewhere(String(MINE));
    expect(JSON.stringify([fx.positions, fx.orders])).toBe(before);
    expect(fx.calls.every((c) => c.what === "searchPositions")).toBe(true);
  });
});
