import { beforeEach, describe, expect, it } from "bun:test";
import { SimClock } from "../core/clock";
import { contractSpec, getInstrument } from "../core/instruments";
import { Logger } from "../core/logger";
import { ok, type InstrumentSpec } from "../core/types";
import { FakeExchange } from "./fakeExchange";
import { runOrderTest, type OrderTestDeps, type OrderTestOptions } from "./orderTest";
import { ProjectXBroker } from "./projectxBroker";

// Tuesday 2026-09-29, 10:00 Central
const NOW = Date.parse("2026-09-29T15:00:00Z");
const SATURDAY = Date.parse("2026-10-03T15:00:00Z");
const MNQ = "CON.F.US.MNQ.Z26";
const PRACTICE = { id: 7, name: "PRAC-V2-1234-87654321", balance: 50_000, canTrade: true, isVisible: true };
const COMBINE = { id: 7, name: "50KTC-SKU-V2-DLL-1234-12345678", balance: 50_000, canTrade: true, isVisible: true };

describe("order test", () => {
  let fx: FakeExchange;
  let specs: Map<string, InstrumentSpec>;
  let clock: SimClock;
  const log = new Logger(new SimClock(NOW), "error", true).scope("broker");

  const deps = (over: Partial<OrderTestDeps> = {}, allowed = ["7"]): OrderTestDeps => {
    const broker = new ProjectXBroker(fx, specs, clock, log, {
      accountId: 7,
      allowedAccounts: allowed,
      bracketMode: "auto",
      fillTimeoutMs: 40,
      pollIntervalMs: 1,
      sleep: () => new Promise((r) => setTimeout(r, 1)),
    });
    return {
      client: fx,
      broker,
      instruments: specs,
      clock,
      session: { hardCloseMin: 15 * 60 + 10, holidays: new Set() },
      lastPrice: async () => ok(20_000),
      ...over,
    };
  };
  const opts = (over: Partial<OrderTestOptions> = {}): OrderTestOptions => ({
    accountId: "7",
    symbol: "MNQ",
    side: "long",
    ...over,
  });
  const failed = (r: Awaited<ReturnType<typeof runOrderTest>>) => r.steps.filter((s) => !s.ok).map((s) => s.name);
  const sent = () => fx.placed.filter((p) => p.type === 2).length;

  beforeEach(() => {
    fx = new FakeExchange(NOW);
    fx.accounts = [PRACTICE];
    specs = new Map([["MNQ", contractSpec("MNQ")]]);
    clock = new SimClock(NOW);
  });

  it("enters, reads the protection back, moves the stop, closes, and leaves the account flat", async () => {
    const r = await runOrderTest(deps(), opts());
    expect(failed(r)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.account).toMatchObject({ id: "7", name: PRACTICE.name, balanceBefore: 50_000 });
    expect(r.contractId).toBe(MNQ);
    expect(r.nativeBrackets).toBe(true);
    expect(r.entry).toEqual({ refPrice: 20_000, fillPrice: 20_000.5, slippageTicks: 2 });
    // Stop two minimum stops below the fill, then moved ten ticks closer
    expect(r.stop).toEqual({ placed: 20_000.5 - 20, movedTo: 20_000.5 - 17.5, readBack: 20_000.5 - 17.5 });
    expect(r.target).toBe(20_000.5 + 40);
    expect(r.exit).toMatchObject({ price: 20_010, reason: "manual" });
    expect(r.fills).toHaveLength(2);
    expect(r.fills.map((f) => f.side)).toEqual(["buy", "sell"]);
    expect(r.leftovers).toEqual({ positions: 0, orders: 0 });
    expect(fx.positions).toEqual([]);
    expect(fx.orders).toEqual([]);
    expect(sent()).toBe(1);
  });

  it("sends one contract, on the account named, and no more", async () => {
    await runOrderTest(deps(), opts({ side: "short" }));
    const entries = fx.placed.filter((p) => p.type === 2);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ accountId: 7, contractId: MNQ, side: 1, size: 1 });
    expect(entries[0]?.customTag).toMatch(/^ordertest-/);
  });

  it("reports when the stop and target had to be placed as separate orders", async () => {
    fx.behavior.rejectBrackets = true;
    const r = await runOrderTest(deps(), opts());
    expect(r.ok).toBe(true);
    expect(r.nativeBrackets).toBe(false);
    expect(r.steps.find((s) => s.name === "Brackets")?.detail).toContain("Auto OCO Brackets");
  });

  it("refuses an account that is not a Practice account unless told otherwise", async () => {
    fx.accounts = [COMBINE];
    const r = await runOrderTest(deps(), opts());
    expect(failed(r)).toEqual(["Account"]);
    expect(r.steps.find((s) => s.name === "Account")?.detail).toContain("--allow-non-practice");
    expect(sent()).toBe(0);

    fx = new FakeExchange(NOW);
    fx.accounts = [COMBINE];
    const again = await runOrderTest(deps(), opts({ allowNonPractice: true }));
    expect(again.ok).toBe(true);
    expect(again.steps.find((s) => s.name === "Account")?.detail).toContain("Not a Practice account, as allowed");
  });

  it("refuses an account that is not on the allowed list", async () => {
    const r = await runOrderTest(deps({}, ["8"]), opts());
    expect(failed(r)).toEqual(["Account"]);
    expect(r.steps.find((s) => s.name === "Account")?.detail).toContain("on the list this engine may trade");
    expect(sent()).toBe(0);
  });

  it("refuses when the market is closed", async () => {
    clock = new SimClock(SATURDAY);
    const r = await runOrderTest(deps(), opts());
    expect(failed(r)).toEqual(["Market open"]);
    expect(sent()).toBe(0);
  });

  it("refuses when the session is nearly over", async () => {
    clock = new SimClock(Date.parse("2026-09-29T20:00:00Z")); // 15:00 CT, ten minutes left
    const r = await runOrderTest(deps(), opts());
    expect(failed(r)).toEqual(["Market open"]);
    expect(r.steps[0]?.detail).toContain("10 minutes left");
    expect(sent()).toBe(0);
  });

  it("refuses when anything is already on the account", async () => {
    fx.positions.push({
      id: 1,
      accountId: 7,
      contractId: "CON.F.US.MGC.Z26",
      creationTimestamp: new Date(NOW).toISOString(),
      type: 1,
      size: 1,
      averagePrice: 2650,
    });
    const r = await runOrderTest(deps(), opts());
    expect(failed(r)).toEqual(["Account is flat"]);
    expect(sent()).toBe(0);
  });

  it("refuses while the engine is trading the same account live", async () => {
    const r = await runOrderTest(deps({ engineLiveOn: async () => "7" }), opts());
    expect(failed(r)).toEqual(["Engine"]);
    expect(sent()).toBe(0);

    fx = new FakeExchange(NOW);
    fx.accounts = [PRACTICE];
    const other = await runOrderTest(deps({ engineLiveOn: async () => "9" }), opts());
    expect(other.ok).toBe(true);
  });

  it("does not guess a price", async () => {
    const r = await runOrderTest(deps({ lastPrice: async () => ({ ok: false, error: "no bars" }) }), opts());
    expect(failed(r)).toEqual(["Price"]);
    expect(sent()).toBe(0);
  });

  it("copes with the broker taking the position out before the stop is moved", async () => {
    const r = await runOrderTest(
      deps({
        onStep: (s) => {
          // The market runs through the stop as soon as protection is confirmed.
          if (s.name === "Protection resting") fx.exit(MNQ, 19_980);
        },
      }),
      opts()
    );
    expect(r.ok).toBe(true);
    expect(r.steps.find((s) => s.name === "Stop move")?.detail).toContain("Skipped");
    expect(r.exit).toMatchObject({ price: 19_980, reason: "stop" });
    expect(r.stop?.movedTo).toBeNull();
    expect(r.leftovers).toEqual({ positions: 0, orders: 0 });
  });

  it("closes the position itself when the round trip fails half way", async () => {
    fx.behavior.closeFails = true;
    const r = await runOrderTest(deps(), opts());
    expect(r.ok).toBe(false);
    expect(failed(r)).toContain("Close");
    // The cleanup uses the exchange directly, which in this fake always fails to close.
    expect(r.steps.find((s) => s.name === "Flat afterwards")?.detail).toContain("Close them by hand");
    expect(r.leftovers.positions).toBe(1);
  });

  it("records a failed entry without pretending anything filled", async () => {
    fx.behavior.rejectAll = "Market is closed";
    const r = await runOrderTest(deps(), opts());
    expect(failed(r)).toEqual(["Entry"]);
    expect(r.entry).toBeNull();
    expect(r.fills).toEqual([]);
    expect(r.steps.map((s) => s.name)).not.toContain("Fills on record");
  });
});
