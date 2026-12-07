import { beforeEach, describe, expect, it } from "bun:test";
import type {
  ApiResponse,
  Order,
  PlaceOrderRequest,
  Position,
  Trade,
} from "../clients/projectx";
import { SimClock } from "../core/clock";
import { contractSpec, getInstrument } from "../core/instruments";
import { Logger } from "../core/logger";
import type { Bar, InstrumentSpec } from "../core/types";
import { KvStore, openDb } from "../storage/db";
import type { EntryRequest } from "./broker";
import { PaperBroker } from "./paperBroker";
import { FakeExchange } from "./fakeExchange";
import { ProjectXBroker, type ProjectXLike } from "./projectxBroker";

const NOW = Date.parse("2026-09-29T15:00:00Z");
const MIN = 60_000;

const instruments = () =>
  new Map<string, InstrumentSpec>([
    ["MNQ", contractSpec("MNQ")],
    ["MGC", contractSpec("MGC")],
  ]);

const entry = (over: Partial<EntryRequest> = {}): EntryRequest => ({
  symbol: "MNQ",
  side: "long",
  qty: 2,
  refPrice: 20000,
  stopPrice: 19980,
  targetPrice: 20040,
  tag: "mai-1",
  ...over,
});

const bar = (i: number, o: number, h: number, l: number, c: number): Bar => ({
  t: NOW + i * MIN,
  o,
  h,
  l,
  c,
  v: 100,
});

// ===========================================================================
// Paper broker
// ===========================================================================

describe("PaperBroker", () => {
  let clock: SimClock;
  let kv: KvStore;
  let broker: PaperBroker;

  beforeEach(() => {
    clock = new SimClock(NOW);
    kv = new KvStore(openDb(":memory:"), () => clock.now());
    broker = new PaperBroker(instruments(), kv, clock, { startingBalance: 50_000 });
    broker.onPrice("MNQ", 20000, NOW);
  });

  it("fills entries with slippage against the trader", async () => {
    const long = await broker.enter(entry());
    expect(long.ok && long.value.price).toBe(20000.25);

    broker.onPrice("MGC", 2500, NOW);
    const short = await broker.enter(
      entry({ symbol: "MGC", side: "short", stopPrice: 2510, targetPrice: 2480, refPrice: 2500 })
    );
    expect(short.ok && short.value.price).toBe(2499.9);
  });

  it("refuses to trade without a recent price", async () => {
    expect((await broker.enter(entry({ symbol: "MGC", stopPrice: 2490, targetPrice: 2520 }))).ok).toBe(false);
    clock.advance(10 * MIN);
    const stale = await broker.enter(entry());
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error).toContain("No recent price");
  });

  it("refuses bad quantities, duplicates, and levels already crossed", async () => {
    expect((await broker.enter(entry({ qty: 0 }))).ok).toBe(false);
    expect((await broker.enter(entry({ qty: 1.5 }))).ok).toBe(false);
    expect((await broker.enter(entry({ stopPrice: 20001 }))).ok).toBe(false);
    expect((await broker.enter(entry({ targetPrice: 20000 }))).ok).toBe(false);
    expect((await broker.enter(entry())).ok).toBe(true);
    expect((await broker.enter(entry())).ok).toBe(false);
  });

  it("stops out on a quote, with slippage, fees and the right P&L", async () => {
    await broker.enter(entry());
    broker.onPrice("MNQ", 19985, NOW + MIN);
    expect(await broker.pollExits()).toEqual([]);

    broker.onPrice("MNQ", 19980, NOW + 2 * MIN);
    const [exit] = await broker.pollExits();
    expect(exit).toMatchObject({ symbol: "MNQ", reason: "stop", price: 19979.75, qty: 2, fees: 2.44 });
    // 20000.25 -> 19979.75 = 82 ticks * $0.50 * 2 contracts, plus fees
    expect(exit!.pnl).toBeCloseTo(-82 - 2.44, 10);

    const acct = await broker.account();
    expect(acct.ok && acct.value.balance).toBeCloseTo(50_000 - 84.44, 10);
    expect((await broker.positions()).ok).toBe(true);
    expect(await broker.pollExits()).toEqual([]);
  });

  it("fills a stop at the worse price when the market jumps through it", async () => {
    await broker.enter(entry());
    broker.onPrice("MNQ", 19950, NOW + MIN);
    const [exit] = await broker.pollExits();
    expect(exit!.price).toBe(19949.75);
  });

  it("fills a target only when price trades through it", async () => {
    await broker.enter(entry());
    broker.onPrice("MNQ", 20040, NOW + MIN); // touch
    expect(await broker.pollExits()).toEqual([]);
    broker.onPrice("MNQ", 20040.25, NOW + 2 * MIN);
    const [exit] = await broker.pollExits();
    expect(exit).toMatchObject({ reason: "target", price: 20040 });
    // 159 ticks * $0.50 * 2, less fees
    expect(exit!.pnl).toBeCloseTo(159 - 2.44, 10);
  });

  it("resolves exits from bars when there is no quote stream", async () => {
    await broker.enter(entry());
    broker.onBar("MNQ", bar(0, 20000, 20010, 19990, 20005), MIN);
    expect(await broker.pollExits()).toEqual([]);
    // spans both levels: the stop is assumed hit first
    broker.onBar("MNQ", bar(1, 20005, 20050, 19975, 20045), MIN);
    const [exit] = await broker.pollExits();
    expect(exit).toMatchObject({ reason: "stop", price: 19979.75, t: NOW + 2 * MIN });
  });

  it("ignores bars that ended before the entry", async () => {
    clock.set(NOW + 5 * MIN);
    broker.onPrice("MNQ", 20000, NOW + 5 * MIN);
    await broker.enter(entry());
    broker.onBar("MNQ", bar(2, 20000, 20100, 19900, 20000), MIN);
    expect(await broker.pollExits()).toEqual([]);
  });

  it("mirrors exits for shorts", async () => {
    await broker.enter(entry({ side: "short", stopPrice: 20020, targetPrice: 19960 }));
    broker.onPrice("MNQ", 19959.75, NOW + MIN);
    const [exit] = await broker.pollExits();
    expect(exit).toMatchObject({ reason: "target", price: 19960 });
    // entry 19999.75 -> 19960 = 159 ticks
    expect(exit!.pnl).toBeCloseTo(159 - 2.44, 10);
  });

  it("moves a stop, but never to or through the market", async () => {
    await broker.enter(entry());
    broker.onPrice("MNQ", 20030, NOW + MIN);
    expect((await broker.moveStop("MNQ", 20000.25)).ok).toBe(true);
    expect((await broker.moveStop("MNQ", 20030)).ok).toBe(false);
    expect((await broker.moveStop("MGC", 1)).ok).toBe(false);

    // price lands exactly on the moved stop: filled there, less a tick of slippage
    broker.onPrice("MNQ", 20000.25, NOW + 2 * MIN);
    const [exit] = await broker.pollExits();
    expect(exit).toMatchObject({ reason: "stop", price: 20000 });
    // a breakeven stop still costs slippage (1 tick * $0.50 * 2 contracts) and fees
    expect(exit!.pnl).toBeCloseTo(-1 - 2.44, 10);
  });

  it("closes at market on request", async () => {
    await broker.enter(entry());
    broker.onPrice("MNQ", 20010, NOW + MIN);
    clock.set(NOW + MIN);
    const res = await broker.close("MNQ", "flatten");
    expect(res.ok && res.value).toMatchObject({ reason: "flatten", price: 20009.75, t: NOW + MIN });
    expect((await broker.close("MNQ", "flatten")).ok).toBe(false);
  });

  it("keeps positions and balance across a restart", async () => {
    await broker.enter(entry());
    const restarted = new PaperBroker(instruments(), kv, clock, { startingBalance: 50_000 });
    const pos = await restarted.positions();
    expect(pos.ok && pos.value).toEqual([
      { symbol: "MNQ", contractId: "MNQ", side: "long", qty: 2, avgPrice: 20000.25 },
    ]);
    restarted.onPrice("MNQ", 19970, NOW + MIN);
    expect((await restarted.pollExits())[0]?.reason).toBe("stop");
    const again = new PaperBroker(instruments(), kv, clock, { startingBalance: 50_000 });
    const acct = await again.account();
    expect(acct.ok && acct.value.balance).toBeLessThan(50_000);
  });
});

// ===========================================================================
// Live broker, against a simulated exchange
// ===========================================================================


describe("ProjectXBroker", () => {
  let fx: FakeExchange;
  let broker: ProjectXBroker;
  let specs: Map<string, InstrumentSpec>;
  const log = new Logger(new SimClock(NOW), "error", true).scope("broker");

  const make = (bracketMode: "auto" | "native" | "managed" = "auto", accountId?: number) => {
    specs = instruments();
    return new ProjectXBroker(fx, specs, new SimClock(NOW), log, {
      accountId,
      bracketMode,
      fillTimeoutMs: 40,
      pollIntervalMs: 1,
      sleep: () => new Promise((r) => setTimeout(r, 1)),
    });
  };

  const marketOrders = () => fx.placed.filter((p) => p.type === 2);
  const stops = () => fx.orders.filter((o) => o.type === 4);

  beforeEach(() => {
    fx = new FakeExchange(NOW);
    broker = make();
  });

  describe("connect", () => {
    it("logs in, picks the account and resolves the active contracts", async () => {
      const r = await broker.connect();
      expect(r.ok && r.value).toMatchObject({ id: "7", name: "50KTC-V2-12345-678", balance: 50_000 });
      expect(specs.get("MNQ")?.contractId).toBe("CON.F.US.MNQ.Z26");
      expect(specs.get("MGC")?.contractId).toBe("CON.F.US.MGC.Z26");
      expect(broker.status().connected).toBe(true);
    });

    it("does not confuse NQ with MNQ", async () => {
      specs = new Map([["NQ", contractSpec("NQ")]]);
      const b = new ProjectXBroker(fx, specs, new SimClock(NOW), log, { bracketMode: "auto" });
      await b.connect();
      expect(specs.get("NQ")?.contractId).toBe("CON.F.US.ENQ.Z26");
      expect(specs.get("NQ")?.tickValue).toBe(5);
    });

    it("reports a failed login with its error code", async () => {
      fx.loginOk = false;
      const r = await broker.connect();
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("code 3");
      expect(broker.status().connected).toBe(false);
    });

    it("will not guess between several accounts", async () => {
      fx.accounts.push({ id: 8, name: "PRAC-V2-1", balance: 150_000, canTrade: true, isVisible: true });
      const r = await broker.connect();
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("2 accounts may be traded. Choose one on the dashboard");
      expect((await make("auto", 8).connect()).ok).toBe(true);
    });

    it("refuses a Live Funded account, which may not use the API", async () => {
      fx.accounts = [{ id: 9, name: "LIVE-FUNDED-9", balance: 0, canTrade: true, isVisible: true }];
      const r = await broker.connect();
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("Live Funded");
    });

    it("refuses an account that cannot trade", async () => {
      fx.accounts[0]!.canTrade = false;
      expect((await broker.connect()).ok).toBe(false);
    });

    it("refuses to trade before connecting", async () => {
      const r = await broker.enter(entry());
      expect(r.ok).toBe(false);
      expect(fx.placed).toHaveLength(0);
    });
  });

  describe("enter", () => {
    beforeEach(async () => {
      await broker.connect();
    });

    it("places one bracketed market order and reads the protection back", async () => {
      const r = await broker.enter(entry());
      expect(r.ok).toBe(true);
      if (!r.ok) return;

      expect(fx.placed).toHaveLength(1);
      expect(fx.placed[0]).toMatchObject({
        contractId: "CON.F.US.MNQ.Z26",
        type: 2,
        side: 0,
        size: 2,
        customTag: "mai-1",
        // 20 points = 80 ticks below for the stop, 160 ticks above for the target
        stopLossBracket: { ticks: -80, type: 4 },
        takeProfitBracket: { ticks: 160, type: 1 },
      });
      // levels follow the actual fill (20000.50), not the signal price
      expect(r.value).toMatchObject({ price: 20000.5, stopPrice: 19980.5, targetPrice: 20040.5 });
      expect(r.value.refs.nativeBrackets).toBe(true);
    });

    it("signs bracket ticks the other way for a short", async () => {
      await broker.enter(entry({ side: "short", stopPrice: 20020, targetPrice: 19960 }));
      expect(fx.placed[0]).toMatchObject({
        side: 1,
        stopLossBracket: { ticks: 80, type: 4 },
        takeProfitBracket: { ticks: -160, type: 1 },
      });
    });

    it("falls back to separate stop and target orders when brackets are rejected", async () => {
      fx.behavior.rejectBrackets = true;
      const r = await broker.enter(entry());
      expect(r.ok).toBe(true);

      expect(fx.placed.map((p) => p.type)).toEqual([2, 2, 4, 1]);
      expect(fx.placed[1]).toMatchObject({ stopLossBracket: null, takeProfitBracket: null });
      // The gateway kept the first tag although it rejected the order, so the
      // second attempt must carry a different one (seen live, 2026-09-29).
      expect(fx.placed[0]?.customTag).toBe("mai-1");
      expect(fx.placed[1]?.customTag).toBe("mai-1-2");
      expect(fx.placed[2]).toMatchObject({ type: 4, side: 1, size: 2, stopPrice: 19980.5, customTag: "mai-1-sl" });
      expect(fx.placed[3]).toMatchObject({ type: 1, side: 1, size: 2, limitPrice: 20040.5 });
      // one position, not two
      expect(fx.positions).toHaveLength(1);

      // and it remembers, so the next entry does not try brackets again
      fx.placed = [];
      broker.onPrice("MGC", 2500);
      await broker.enter(entry({ symbol: "MGC", stopPrice: 2490, targetPrice: 2520, refPrice: 2500 }));
      expect(fx.placed[0]).toMatchObject({ stopLossBracket: null });
    });

    it("closes the position at once if the protective stop is rejected", async () => {
      fx.behavior = { rejectBrackets: true, rejectStops: true };
      const r = await broker.enter(entry());
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("could not place a stop");
      expect(fx.positions).toHaveLength(0);
      expect(fx.orders).toHaveLength(0);
      expect((await broker.pollExits())).toEqual([]);
    });

    it("keeps the trade when only the target is rejected, since the stop protects it", async () => {
      fx.behavior = { rejectBrackets: true, rejectTargets: true };
      const r = await broker.enter(entry());
      expect(r.ok).toBe(true);
      expect(stops()).toHaveLength(1);
    });

    it("closes the position if the broker attached the stop on the wrong side", async () => {
      fx.behavior.invertBrackets = true;
      const r = await broker.enter(entry());
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("wrong side");
      expect(fx.positions).toHaveLength(0);
      expect(fx.orders).toHaveLength(0);
    });

    it("does not double the position when the request times out but the order was placed", async () => {
      fx.behavior.entryTimesOut = "placed";
      const r = await broker.enter(entry());
      expect(r.ok).toBe(true);
      expect(marketOrders()).toHaveLength(1);
      expect(fx.positions).toHaveLength(1);
      expect(fx.positions[0]?.size).toBe(2);
      expect(stops()).toHaveLength(1);
    });

    it("reports failure, and sends nothing more, when a timed-out order never appears", async () => {
      fx.behavior.entryTimesOut = "lost";
      const r = await broker.enter(entry());
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("could not be confirmed");
      expect(marketOrders()).toHaveLength(1);
      expect(fx.positions).toHaveLength(0);
    });

    it("gives up cleanly on an order that never fills", async () => {
      fx.behavior.neverFills = true;
      const r = await broker.enter(entry());
      expect(r.ok).toBe(false);
      expect(fx.orders).toHaveLength(0);
    });

    it("passes a rejection through without retrying it as something else in native mode", async () => {
      const native = make("native");
      await native.connect();
      fx.placed = [];
      fx.behavior.rejectBrackets = true;
      const r = await native.enter(entry());
      expect(r.ok).toBe(false);
      expect(fx.placed).toHaveLength(1);
    });

    it("never uses brackets in managed mode", async () => {
      const managed = make("managed");
      await managed.connect();
      fx.placed = [];
      expect((await managed.enter(entry())).ok).toBe(true);
      expect(fx.placed.map((p) => p.type)).toEqual([2, 4, 1]);
    });

    it("surfaces an ordinary rejection", async () => {
      fx.behavior.rejectAll = "Trading is not permitted at this time";
      const r = await broker.enter(entry());
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("not permitted");
      expect(fx.positions).toHaveLength(0);
    });

    it("will not trade a contract the account already holds", async () => {
      fx.positions.push({
        id: 1, accountId: 7, contractId: "CON.F.US.MNQ.Z26",
        creationTimestamp: "", type: 1, size: 1, averagePrice: 19990,
      });
      const r = await broker.enter(entry());
      expect(r.ok).toBe(false);
      expect(fx.placed).toHaveLength(0);
    });

    it("rejects nonsense before anything is sent", async () => {
      expect((await broker.enter(entry({ qty: 0 }))).ok).toBe(false);
      expect((await broker.enter(entry({ stopPrice: 20000 }))).ok).toBe(false);
      expect((await broker.enter(entry({ symbol: "ZZZ" }))).ok).toBe(false);
      expect(fx.placed).toHaveLength(0);
    });
  });

  describe("managing and exiting", () => {
    it("never counts less in fees than the instrument's round turn, because fills under-report them", async () => {
      // Seen live 2026-09-29: fills showed $0.36 a side, the balance fell by $1.22.
      await broker.connect();
      fx.behavior.feePerFill = 0.36;
      await broker.enter(entry()); // two contracts
      fx.exit("CON.F.US.MNQ.Z26", 20010.5); // +10 points on 2 = $40 gross
      const [exit] = await broker.pollExits();
      expect(exit?.fees).toBeCloseTo(2.44, 9);
      expect(exit?.pnl).toBeCloseTo(40 - 2.44, 9);
    });

    beforeEach(async () => {
      await broker.connect();
      await broker.enter(entry());
    });

    it("moves the resting stop order", async () => {
      expect((await broker.moveStop("MNQ", 20000.5)).ok).toBe(true);
      expect(stops()[0]?.stopPrice).toBe(20000.5);
      expect((await broker.moveStop("MGC", 1)).ok).toBe(false);
    });

    it("reports no exit while the position is open", async () => {
      expect(await broker.pollExits()).toEqual([]);
    });

    it("detects a stop-out and reads the real result back from the account", async () => {
      fx.exit("CON.F.US.MNQ.Z26", 19980.5);
      const [exit] = await broker.pollExits();
      // 80 ticks * $0.50 * 2 = -$80 gross; fees are 2 fills * $0.61 * 2 contracts
      expect(exit).toMatchObject({ symbol: "MNQ", reason: "stop", price: 19980.5, qty: 2 });
      expect(exit!.fees).toBeCloseTo(2.44, 10);
      expect(exit!.pnl).toBeCloseTo(-82.44, 10);
      expect(await broker.pollExits()).toEqual([]);
    });

    it("cancels the leftover bracket leg so it cannot open a new position", async () => {
      expect(fx.orders).toHaveLength(2);
      fx.exit("CON.F.US.MNQ.Z26", 20040.5);
      fx.orders = fx.orders.filter((o) => o.type !== 1); // the target filled
      const [exit] = await broker.pollExits();
      expect(exit?.reason).toBe("target");
      expect(fx.orders).toHaveLength(0);
    });

    it("closes on request, cancelling working orders first", async () => {
      const r = await broker.close("MNQ", "flatten");
      expect(r.ok && r.value).toMatchObject({ reason: "flatten", price: 20010 });
      expect(fx.positions).toHaveLength(0);
      expect(fx.orders).toHaveLength(0);
      expect(await broker.pollExits()).toEqual([]);
    });

    it("keeps tracking a position whose close was refused", async () => {
      fx.behavior.closeFails = true;
      const r = await broker.close("MNQ", "flatten");
      expect(r.ok).toBe(false);
      fx.behavior.closeFails = false;
      expect((await broker.close("MNQ", "flatten")).ok).toBe(true);
    });

    it("treats a failed position poll as unknown, not as flat", async () => {
      const real = fx.searchPositions.bind(fx);
      fx.searchPositions = async () => ({ success: false, error: "timeout" }) as never;
      expect(await broker.pollExits()).toEqual([]);
      fx.searchPositions = real;
      fx.exit("CON.F.US.MNQ.Z26", 19980.5);
      expect(await broker.pollExits()).toHaveLength(1);
    });

    it("maps account positions back to symbols", async () => {
      const r = await broker.positions();
      expect(r.ok && r.value).toEqual([
        { symbol: "MNQ", contractId: "CON.F.US.MNQ.Z26", side: "long", qty: 2, avgPrice: 20000.5 },
      ]);
    });
  });

  it("re-adopts a position after a restart and then detects its exit", async () => {
    await broker.connect();
    await broker.enter(entry());

    const restarted = make();
    await restarted.connect();
    expect(await restarted.pollExits()).toEqual([]);
    expect(
      restarted.adopt({
        symbol: "MNQ", side: "long", qty: 2, entry: 20000.5, entryT: NOW,
        stop: 19980.5, target: 20040.5, tag: "mai-1",
      }).ok
    ).toBe(true);

    fx.exit("CON.F.US.MNQ.Z26", 20040.5);
    const [exit] = await restarted.pollExits();
    expect(exit).toMatchObject({ reason: "target", qty: 2 });
  });
});
