import { describe, expect, it } from "bun:test";
import { SimClock } from "../core/clock";
import { loadConfig } from "../core/config";
import { contractSpec, getInstrument, marketOf, siblings, wholeOf } from "../core/instruments";
import { Logger } from "../core/logger";
import type { Candidate } from "../core/types";
import { buildInstruments, buildVehicles, tradableInstruments } from "../engine/runtime";
import { Bandit } from "../learning/bandit";
import { Lessons } from "../learning/lessons";
import { initialAccountState, RiskEngine } from "../risk/riskEngine";
import { KvStore, openDb } from "../storage/db";
import { Journal } from "../storage/journal";
import { rulesFor } from "../topstep/rules";
import { PaperBroker } from "./paperBroker";
import { TradeManager } from "./tradeManager";

// Tuesday 2026-09-29, 10:00 CT
const NOW = Date.parse("2026-09-29T15:00:00Z");
const MIN = 60_000;

describe("a market and its contract sizes", () => {
  it("names a market by its full-size contract and knows the sizes it trades in", () => {
    // A market comes in its smallest size: the unit trades are sized and judged in.
    expect(getInstrument("NQ")).toMatchObject({ symbol: "NQ", root: "MNQ", tickValue: 0.5, miniEquivalent: 0.1 });
    expect(wholeOf("NQ")).toMatchObject({ symbol: "NQ", root: "NQ", tickValue: 5, miniEquivalent: 1 });
    expect(wholeOf("CL")?.root).toBe("CL");
    // Bitcoin trades in its micro alone, and a Treasury in its one size.
    expect(getInstrument("BTC")).toMatchObject({ symbol: "BTC", root: "MBT" });
    expect(wholeOf("BTC")).toBeNull();
    expect(wholeOf("ZN")).toBeNull();
    // A contract size is asked for by its exchange root, and says which market it is.
    expect(contractSpec("MNQ")).toMatchObject({ symbol: "NQ", root: "MNQ" });
    expect(marketOf("MNQ")).toBe("NQ");
    expect(marketOf("MBT")).toBe("BTC");
    expect(marketOf("NQ")).toBe("NQ");
    expect(marketOf("XYZ")).toBeNull();
    expect(siblings("MNQ")).toEqual(["NQ", "MNQ"]);
    // A micro is not a market.
    expect(() => getInstrument("MNQ")).toThrow("contract size of NQ");

    const config = loadConfig({ FEED: "sim", SYMBOLS: "NQ,ES,GC,CL,BTC" });
    const instruments = buildInstruments(config);
    expect([...instruments.keys()]).toEqual(["NQ", "ES", "GC", "CL", "BTC"]);
    const vehicles = buildVehicles(instruments);
    expect([...vehicles.entries()].map(([k, v]) => `${k}>${v.root}`)).toEqual(["NQ>NQ", "ES>ES", "GC>GC", "CL>CL"]);
    // Orders go to contracts, which are known by their roots.
    const all = tradableInstruments(instruments, vehicles);
    expect([...all.keys()].sort()).toEqual(["CL", "ES", "GC", "MBT", "MCL", "MES", "MGC", "MNQ", "NQ"]);
  });

  it("covers every market the gateway offers, the grains and livestock with their hours", () => {
    const all = buildInstruments(loadConfig({ FEED: "sim" }));
    expect(all.size).toBe(36);
    expect(all.get("HE")).toMatchObject({ symbol: "HE", root: "HE", name: "Lean Hogs", group: "agriculture", hours: { openMin: 510, hardCloseMin: 780 } });
    expect(all.get("ZC")?.hours).toEqual({ openMin: 510, hardCloseMin: 795 });
    expect(all.get("NQ")?.hours).toBeUndefined();
    // The pound trades in its micro as well, on the same tick
    expect(all.get("6B")).toMatchObject({ root: "M6B", tickSize: 0.0001, tickValue: 0.625 });
    expect(siblings("6B")).toEqual(["6B", "M6B"]);
  });

  it("reads a list written in micros as the markets they belong to", () => {
    const config = loadConfig({ FEED: "sim", SYMBOLS: "MNQ,NQ,MES,MBT" });
    expect(config.symbols).toEqual(["NQ", "ES", "BTC"]);
  });

  it("opens a market's signal in its full-size contract, manages it there, and settles it at that contract's tick value", async () => {
    const clock = new SimClock(NOW);
    const db = openDb(":memory:");
    const journal = new Journal(db, clock);
    const cfg = loadConfig({ FEED: "sim", SYMBOLS: "NQ" });
    const instruments = buildInstruments(cfg);
    const vehicles = buildVehicles(instruments);
    const tradables = tradableInstruments(instruments, vehicles);
    const rules = rulesFor("combine", 150_000);
    const broker = new PaperBroker(tradables, new KvStore(db, () => clock.now()), clock, { startingBalance: 150_000 });
    const risk = new RiskEngine(rules, cfg.risk, cfg.compliance, initialAccountState(rules, NOW));
    const log = new Logger(clock, "error", true).scope("trades");
    const trades = new TradeManager(broker, journal, risk, new Bandit(db, clock), new Lessons(db, clock), tradables, clock, log);

    // Prices reach the broker for both sizes, as the engine forwards them.
    broker.onPrice("MNQ", 20000, NOW);
    broker.onPrice("NQ", 20000, NOW);
    const candidate: Candidate = {
      t: NOW, symbol: "NQ", strategyId: "s", strategyName: "S", side: "long",
      entry: 20000, stop: 19980, target: 20040, riskTicks: 80, targetR: 2,
      regime: "ranging", session: "rth_open", features: {}, plan: {},
    };
    const opened = await trades.open({ candidate, candidateId: 1, qty: 1, thesis: null, plan: {}, lessonsUsed: [], vehicle: "NQ" });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.symbol).toBe("NQ");
    expect(opened.value.vehicle).toBe("NQ");
    expect(trades.has("NQ")).toBe(true);

    // The broker holds NQ, and the engine counts it as its own, at a mini's weight.
    const positions = await broker.positions();
    expect(positions.ok && positions.value.map((p) => p.symbol)).toEqual(["NQ"]);
    const exposure = trades.exposures(positions.ok ? positions.value : [])[0];
    expect(exposure).toMatchObject({ symbol: "NQ", market: "NQ", managed: true, miniEquivalent: 1 });

    // Open result is read from the price of the contract held, in R.
    broker.onPrice("NQ", 20010, NOW + MIN);
    expect(trades.openR("NQ")).toBeCloseTo((20010 - 20000.25) / 20.25, 3);
    expect(trades.unrealized()).toBeCloseTo(((20010 - 20000.25) / 0.25) * 5, 3);

    // Stopped out: the exit comes back under the contract and settles the trade at $5 a tick.
    broker.onPrice("NQ", 19980, NOW + 2 * MIN);
    const closed = await trades.syncExits();
    expect(closed).toHaveLength(1);
    const t = closed[0]!;
    expect(t.status).toBe("closed");
    expect(t.exitReason).toBe("stop");
    // 20000.25 in, 19979.75 out: 82 ticks at $5, plus the mini's $3.78 round turn
    expect(t.pnl).toBeCloseTo(-(82 * 5) - 3.78, 2);
    expect(t.rMultiple).toBeCloseTo(t.pnl! / (81 * 5), 2);
    expect(trades.has("NQ")).toBe(false);
  });

  it("opens in the micro when no size is named, and counts the position under its market", async () => {
    const clock = new SimClock(NOW);
    const db = openDb(":memory:");
    const journal = new Journal(db, clock);
    const cfg = loadConfig({ FEED: "sim", SYMBOLS: "NQ" });
    const instruments = buildInstruments(cfg);
    const tradables = tradableInstruments(instruments, buildVehicles(instruments));
    const rules = rulesFor("combine", 150_000);
    const broker = new PaperBroker(tradables, new KvStore(db, () => clock.now()), clock, { startingBalance: 150_000 });
    const risk = new RiskEngine(rules, cfg.risk, cfg.compliance, initialAccountState(rules, NOW));
    const log = new Logger(clock, "error", true).scope("trades");
    const trades = new TradeManager(broker, journal, risk, new Bandit(db, clock), new Lessons(db, clock), tradables, clock, log);
    broker.onPrice("MNQ", 20000, NOW);
    const candidate: Candidate = {
      t: NOW, symbol: "NQ", strategyId: "s", strategyName: "S", side: "long",
      entry: 20000, stop: 19980, target: 20040, riskTicks: 80, targetR: 2,
      regime: "ranging", session: "rth_open", features: {}, plan: {},
    };
    const opened = await trades.open({ candidate, candidateId: 1, qty: 3, thesis: null, plan: {}, lessonsUsed: [] });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect([opened.value.symbol, opened.value.vehicle, opened.value.qty]).toEqual(["NQ", "MNQ", 3]);
    const positions = await broker.positions();
    expect(positions.ok && positions.value.map((p) => p.symbol)).toEqual(["MNQ"]);
    expect(trades.exposures(positions.ok ? positions.value : [])[0]).toMatchObject({ symbol: "MNQ", market: "NQ", managed: true, miniEquivalent: 0.1 });
    // It closes by the market's name, in the contract it is held in.
    broker.onPrice("MNQ", 20010, NOW + MIN);
    const closed = await trades.close("NQ", "manual");
    expect(closed.ok && closed.value.vehicle).toBe("MNQ");
  });

  it("resumes a trade held in the full-size contract after a restart", async () => {
    const clock = new SimClock(NOW);
    const db = openDb(":memory:");
    const journal = new Journal(db, clock);
    const cfg = loadConfig({ FEED: "sim", SYMBOLS: "NQ" });
    const instruments = buildInstruments(cfg);
    const tradables = tradableInstruments(instruments, buildVehicles(instruments));
    const rules = rulesFor("combine", 150_000);
    const kv = new KvStore(db, () => clock.now());
    const risk = new RiskEngine(rules, cfg.risk, cfg.compliance, initialAccountState(rules, NOW));
    const log = new Logger(clock, "error", true).scope("trades");
    const make = () =>
      new TradeManager(new PaperBroker(tradables, kv, clock, { startingBalance: 150_000 }), journal, risk, new Bandit(db, clock), new Lessons(db, clock), tradables, clock, log);

    const first = make();
    first["broker"].onPrice("NQ", 20000, NOW);
    const candidate: Candidate = {
      t: NOW, symbol: "NQ", strategyId: "s", strategyName: "S", side: "long",
      entry: 20000, stop: 19980, target: 20040, riskTicks: 80, targetR: 2,
      regime: "ranging", session: "rth_open", features: {}, plan: {},
    };
    expect((await first.open({ candidate, candidateId: 1, qty: 1, thesis: null, plan: {}, lessonsUsed: [], vehicle: "NQ" })).ok).toBe(true);

    const adopted: string[] = [];
    const second = make();
    expect(await second.restore((t) => { adopted.push(t.vehicle ?? t.symbol); return { ok: true, value: undefined }; })).toBe(1);
    expect(adopted).toEqual(["NQ"]);
    // The paper broker's position survived in the store, and closes through the contract it is in.
    second["broker"].onPrice("NQ", 19970, NOW + MIN);
    expect((await second.syncExits()).map((t) => [t.symbol, t.vehicle, t.exitReason])).toEqual([["NQ", "NQ", "stop"]]);
  });
});
