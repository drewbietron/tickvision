import { beforeEach, describe, expect, it } from "bun:test";
import { loadConfig, type AppConfig } from "../core/config";
import { contractSpec, getInstrument, wholeOf } from "../core/instruments";
import type { Candidate } from "../core/types";
import {
  initialAccountState,
  RiskEngine,
  type EntryContext,
  type OpenExposure,
} from "./riskEngine";
import { detectAccount, rulesFor, venueMaxMini, type RuleOptions } from "../topstep/rules";

const MNQ = getInstrument("NQ");
const MES = getInstrument("ES");
const MGC = getInstrument("GC");
const MCL = getInstrument("CL");
const MBT = getInstrument("BTC");

const utc = (iso: string) => Date.parse(iso);
// Tuesday 2026-09-29, 10:00 CT
const NOW = utc("2026-09-29T15:00:00Z");

const config = (env: Record<string, string> = {}): AppConfig => loadConfig(env);

function engine(
  type: "combine" | "xfa" | "practice" = "combine",
  size = 50_000,
  env: Record<string, string> = {},
  options: RuleOptions = {}
): RiskEngine {
  const cfg = config(env);
  const rules = rulesFor(type, size, options);
  return new RiskEngine(
    rules,
    cfg.risk,
    cfg.compliance,
    initialAccountState(rules, NOW)
  );
}

const candidate = (over: Partial<Candidate> = {}): Candidate => ({
  t: NOW,
  symbol: "NQ",
  strategyId: "s",
  strategyName: "S",
  side: "long",
  entry: 20000,
  stop: 19980,
  target: 20040,
  riskTicks: 80,
  targetR: 2,
  regime: "ranging",
  session: "rth_open",
  features: {},
  plan: {},
  ...over,
});

const ctx = (over: Partial<EntryContext> = {}): EntryContext => ({
  now: NOW,
  mode: "paper",
  exposures: [],
  news: { blackout: false, sizeCap: false },
  vpnActive: false,
  sizeFactor: 1,
  ...over,
});

const exposure = (over: Partial<OpenExposure> = {}): OpenExposure => ({
  symbol: "GC",
  side: "long",
  qty: 1,
  miniEquivalent: 0.1,
  group: "metals",
  managed: true,
  ...over,
});

const failed = (r: RiskEngine, c = candidate(), x = ctx(), inst = MNQ) =>
  r
    .checkEntry(c, inst, x)
    .checks.filter((k) => !k.ok)
    .map((k) => k.name);

describe("rule profiles", () => {
  it("matches the published Trading Combine parameters", () => {
    expect(rulesFor("combine", 50_000)).toMatchObject({
      startingBalance: 50_000,
      maxLossLimit: 2000,
      profitTarget: 3000,
      maxMiniEquivalents: 5,
      consistencyPct: 0.55,
    });
    expect(rulesFor("combine", 100_000)).toMatchObject({
      maxLossLimit: 3000,
      profitTarget: 6000,
      maxMiniEquivalents: 10,
    });
    expect(rulesFor("combine", 150_000)).toMatchObject({
      maxLossLimit: 4500,
      profitTarget: 9000,
      maxMiniEquivalents: 15,
    });
  });

  it("starts an Express Funded account at zero, with no profit target", () => {
    expect(rulesFor("xfa", 50_000)).toMatchObject({
      startingBalance: 0,
      floorLockBalance: 0,
      profitTarget: null,
    });
  });

  it("applies the 40% consistency target only on the Consistency payout path", () => {
    expect(rulesFor("xfa", 50_000).consistencyPct).toBeNull();
    expect(rulesFor("xfa", 50_000, { payoutPath: "standard" }).consistencyPct).toBeNull();
    expect(rulesFor("xfa", 50_000, { payoutPath: "consistency" }).consistencyPct).toBe(0.4);
  });

  it("leaves the optional daily loss limit off unless enabled", () => {
    expect(rulesFor("combine", 50_000).dailyLossLimit).toBeNull();
    expect(
      rulesFor("combine", 50_000, { dailyLossLimitEnabled: true }).dailyLossLimit
    ).toBe(1000);
  });

  it("applies the scaling plan by balance", () => {
    const xfa = rulesFor("xfa", 50_000);
    expect(venueMaxMini(xfa, 0)).toBe(2);
    expect(venueMaxMini(xfa, 1499.99)).toBe(2);
    expect(venueMaxMini(xfa, 1500)).toBe(3);
    // The chart reads "$1,500 - $2,000" and "Above $2,000".
    expect(venueMaxMini(xfa, 2000)).toBe(3);
    expect(venueMaxMini(xfa, 2000.01)).toBe(5);
    expect(venueMaxMini(xfa, 2500)).toBe(5);
    expect(venueMaxMini(rulesFor("combine", 50_000), 0)).toBe(5);
  });

  it("reads type and size from an account name", () => {
    expect(detectAccount("50KTC-V2-12345-678")).toMatchObject({ type: "combine", size: 50_000 });
    expect(detectAccount("EXPRESS-V2-150K-99")).toMatchObject({ type: "xfa", size: 150_000 });
    expect(detectAccount("PRAC-V2-1234")).toMatchObject({ type: "practice" });
    expect(detectAccount("LIVE-7781").liveFunded).toBe(true);
    expect(detectAccount("mystery")).toEqual({ type: undefined, size: undefined, liveFunded: false });
  });
});

describe("loss floor (Maximum Loss Limit)", () => {
  it("starts one MLL below the starting balance", () => {
    expect(engine().state.lossFloor).toBe(48_000);
    expect(engine("xfa").state.lossFloor).toBe(-2000);
  });

  it("trails end-of-day balance up and never down", () => {
    const r = engine();
    r.recordClose(500, NOW);
    r.rollover(utc("2026-09-30T15:00:00Z"));
    expect(r.state.lossFloor).toBe(48_500);

    r.recordClose(-500, utc("2026-09-30T15:00:00Z"));
    r.rollover(utc("2026-10-01T15:00:00Z"));
    expect(r.state.lossFloor).toBe(48_500);
    expect(r.cushion).toBe(1500);
  });

  it("locks at the starting balance in a Combine", () => {
    const r = engine();
    r.recordClose(2500, NOW);
    r.rollover(utc("2026-09-30T15:00:00Z"));
    expect(r.state.lossFloor).toBe(50_000);
    r.recordClose(1000, utc("2026-09-30T15:00:00Z"));
    r.rollover(utc("2026-10-01T15:00:00Z"));
    expect(r.state.lossFloor).toBe(50_000);
  });

  it("locks at zero in an Express Funded account", () => {
    const r = engine("xfa");
    r.recordClose(2600, NOW);
    r.rollover(utc("2026-09-30T15:00:00Z"));
    expect(r.state.lossFloor).toBe(0);
  });

  it("does not trail on intraday profit, only at the day boundary", () => {
    const r = engine();
    r.recordClose(800, NOW);
    expect(r.state.lossFloor).toBe(48_000);
    expect(r.rollover(NOW + 60_000)).toBe(false);
    expect(r.state.lossFloor).toBe(48_000);
  });

  it("counts unrealized losses against the cushion in real time", () => {
    const r = engine();
    r.setUnrealized(-700);
    expect(r.cushion).toBe(1300);
    expect(r.dayPnl).toBe(-700);
  });
});

describe("position sizing", () => {
  it("risks a fraction of the cushion, including fees and slippage allowance", () => {
    const r = engine();
    const d = r.checkEntry(candidate(), MNQ, ctx());
    // budget = 6% of $2,000 = $120; per contract = 82 ticks * $0.50 + $1.22 = $42.22
    expect(d.allowed).toBe(true);
    expect(d.qty).toBe(2);
    expect(d.riskUsd).toBeCloseTo(84.44, 2);
  });

  it("shrinks as the cushion shrinks", () => {
    const r = engine();
    r.recordClose(-400, NOW - 3_600_000);
    r.state.consecutiveLosses = 0;
    // daily budget 25% of 2000 = 500, 100 left after a 400 loss
    const d = r.checkEntry(candidate(), MNQ, ctx());
    expect(d.qty).toBe(2); // min(6% of 1600 = 96, 100 left) / 42.22
    r.recordClose(-60, NOW - 1_800_000);
    r.state.consecutiveLosses = 0;
    expect(r.checkEntry(candidate(), MNQ, ctx()).qty).toBe(0);
  });

  it("honors the hard dollar cap per trade", () => {
    const r = engine("combine", 150_000, { MAX_RISK_PER_TRADE_USD: "50" });
    expect(r.checkEntry(candidate(), MNQ, ctx()).qty).toBe(1);
  });

  it("scales with the size factor and clamps it to [0, 1]", () => {
    const r = engine("combine", 150_000);
    const full = r.checkEntry(candidate(), MNQ, ctx()).qty;
    const half = r.checkEntry(candidate(), MNQ, ctx({ sizeFactor: 0.5 })).qty;
    const over = r.checkEntry(candidate(), MNQ, ctx({ sizeFactor: 5 })).qty;
    expect(half).toBeLessThan(full);
    expect(over).toBe(full);
    expect(r.checkEntry(candidate(), MNQ, ctx({ sizeFactor: 0 })).allowed).toBe(false);
  });

  it("refuses rather than oversizing when one contract exceeds the budget", () => {
    const r = engine();
    const wide = candidate({ riskTicks: 400, stop: 19900 });
    const d = r.checkEntry(wide, MNQ, ctx());
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain("below");
  });

  it("caps total exposure in mini-equivalents", () => {
    const r = engine("combine", 150_000, {
      MAX_MINI_EQUIVALENTS: "0.3",
      MAX_RISK_PER_TRADE_USD: "5000",
      RISK_PER_TRADE_PCT: "0.5",
      DAILY_LOSS_PCT_OF_CUSHION: "1",
    });
    const d = r.checkEntry(candidate(), MNQ, ctx({ exposures: [exposure({ qty: 1 })] }));
    // 0.3 allowed, 0.1 used by gold -> room for 2 micros
    expect(d.qty).toBe(2);
    expect(d.checks.find((c) => c.name === "size")?.detail).toContain("capped");
  });

  describe("whole minis", () => {
    const NQ = contractSpec("NQ");
    // A budget that buys several minis: a $150K account risking half its cushion.
    const roomy = { MAX_RISK_PER_TRADE_USD: "5000", RISK_PER_TRADE_PCT: "0.5", DAILY_LOSS_PCT_OF_CUSHION: "1", MAX_MINI_EQUIVALENTS: "10" };

    it("sends a trade in minis when the budget buys at least one, for a third of the fees", () => {
      const r = engine("combine", 150_000, roomy);
      const inMicros = r.checkEntry(candidate(), MNQ, ctx());
      const d = r.checkEntry(candidate(), MNQ, ctx({ vehicle: NQ }));
      expect(d.allowed).toBe(true);
      expect(d.vehicle).toBe("NQ");
      // 82 ticks at $5 plus $3.78 a round turn, against the same budget in micros.
      expect(d.qty).toBe(Math.floor(inMicros.qty / 10));
      expect(d.riskUsd).toBeCloseTo(d.qty * (82 * 5 + 3.78), 2);
      expect(d.checks.find((c) => c.name === "size")?.detail).toContain(`${d.qty} NQ, whole minis in place of ${d.qty * 10} MNQ`);
      expect(inMicros.vehicle).toBe("MNQ");
    });

    it("keeps to micros when the budget is short of a mini, or when told to", () => {
      // The default Combine budget on a $50K account buys micros only.
      const small = engine().checkEntry(candidate(), MNQ, ctx({ vehicle: NQ }));
      expect(small.vehicle).toBe("MNQ");
      expect(small.qty).toBeGreaterThanOrEqual(1);
      const off = engine("combine", 150_000, { ...roomy, PREFER_MINI: "false" }).checkEntry(candidate(), MNQ, ctx({ vehicle: NQ }));
      expect(off.vehicle).toBe("MNQ");
      expect(off.qty).toBeGreaterThanOrEqual(10);
    });

    it("falls back to micros around a CPI release, when Topstep bars the minis", () => {
      const r = engine("combine", 150_000, roomy);
      const news = { blackout: false, sizeCap: true, event: "US CPI (MoM)", minutesUntil: 20 };
      const d = r.checkEntry(candidate(), MNQ, ctx({ vehicle: NQ, news }));
      expect(d.vehicle).toBe("MNQ");
      // Topstep caps the micros at 9 on a $150K account around a CPI release.
      expect(d.qty).toBeGreaterThanOrEqual(1);
      expect(d.qty).toBeLessThanOrEqual(9);
    });

    it("counts a mini against exposure at its full weight", () => {
      const r = engine("combine", 150_000, { ...roomy, MAX_MINI_EQUIVALENTS: "1.05" });
      // One mini already held leaves room for no second mini, so the micros carry what is left.
      const d = r.checkEntry(candidate(), MNQ, ctx({ vehicle: NQ, exposures: [exposure({ symbol: "ES", qty: 1, miniEquivalent: 1, group: "energy" })] }));
      expect(d.vehicle).toBe("MNQ");
      expect(d.qty).toBe(0);
      expect(d.reason).toContain("Exposure limit");
    });
  });

  it("uses the Express Funded scaling plan as the venue limit", () => {
    const r = engine("xfa", 50_000, { MAX_MINI_EQUIVALENTS: "10" });
    expect(r.maxMiniAllowed({ blackout: false, sizeCap: false })).toBe(2);
  });
});

describe("pre-trade checks", () => {
  let r: RiskEngine;
  beforeEach(() => {
    r = engine();
  });

  it("passes a clean setup and reports every check", () => {
    const d = r.checkEntry(candidate(), MNQ, ctx());
    expect(d.allowed).toBe(true);
    expect(d.checks.every((c) => c.ok)).toBe(true);
    expect(d.checks.length).toBeGreaterThan(10);
  });

  it("blocks when halted", () => {
    r.halt("kill switch", false);
    expect(failed(r)).toContain("halt");
  });

  it("blocks outside the session and near the hard close", () => {
    expect(failed(r, candidate(), ctx({ now: utc("2026-09-29T21:00:00Z") }))).toContain("session"); // 16:00
    expect(failed(r, candidate(), ctx({ now: utc("2026-10-03T15:00:00Z") }))).toContain("session"); // Sat
    // 14:50 CT: 20 min to close, inside the 25 min no-entry window
    expect(failed(r, candidate(), ctx({ now: utc("2026-09-29T19:50:00Z") }))).toContain("session");
    // 14:40 CT: 30 min to close
    expect(failed(r, candidate(), ctx({ now: utc("2026-09-29T19:40:00Z") }))).not.toContain("session");
  });

  it("blocks on holidays", () => {
    expect(failed(r, candidate(), ctx({ now: utc("2026-11-26T16:00:00Z") }))).toContain("session");
  });

  it("blocks during a news blackout and says which event", () => {
    const d = r.checkEntry(
      candidate(),
      MNQ,
      ctx({ news: { blackout: true, sizeCap: true, event: "CPI", minutesUntil: 4 } })
    );
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain("CPI");
  });

  it("caps size near major news even outside the blackout", () => {
    const big = engine("combine", 150_000, { MAX_MINI_EQUIVALENTS: "15" });
    expect(big.maxMiniAllowed({ blackout: false, sizeCap: false })).toBe(15);
    expect(big.maxMiniAllowed({ blackout: false, sizeCap: true })).toBe(7.5);
  });

  it("blocks after the daily loss budget is spent", () => {
    r.recordClose(-500, NOW - 3_600_000);
    r.state.consecutiveLosses = 0;
    expect(failed(r)).toContain("daily_loss");
  });

  it("counts open losses toward the daily loss budget", () => {
    r.setUnrealized(-500);
    expect(failed(r)).toContain("daily_loss");
  });

  it("blocks when the cushion is at the safety margin", () => {
    r.state.dayStartCushion = 10_000; // isolate from the daily budget
    r.setUnrealized(-1500);
    expect(failed(r)).toContain("cushion");
  });

  it("puts no cap on trades a day unless one is set", () => {
    for (let i = 0; i < 40; i++) r.recordEntry(NOW - 3_600_000);
    expect(failed(r)).not.toContain("trade_count");
  });

  it("blocks after a daily trade cap, when one is set", () => {
    const capped = engine("combine", 50_000, { MAX_TRADES_PER_DAY: "8" });
    for (let i = 0; i < 8; i++) capped.recordEntry(NOW - 3_600_000);
    expect(failed(capped)).toContain("trade_count");
  });

  it("enforces a cooldown after consecutive losses, then releases it", () => {
    for (let i = 0; i < 3; i++) r.recordClose(-20, NOW);
    expect(failed(r)).toContain("cooldown");
    expect(failed(r, candidate(), ctx({ now: NOW + 61 * 60_000 }))).not.toContain("cooldown");
  });

  it("resets the loss streak on a win", () => {
    r.recordClose(-20, NOW);
    r.recordClose(-20, NOW);
    r.recordClose(30, NOW);
    r.recordClose(-20, NOW);
    expect(failed(r)).not.toContain("cooldown");
  });

  it("spaces entries apart", () => {
    r.recordEntry(NOW - 2 * 60_000);
    expect(failed(r)).toContain("entry_spacing");
    expect(failed(r, candidate(), ctx({ now: NOW + 4 * 60_000 }))).not.toContain("entry_spacing");
  });

  it("allows one position per instrument and per correlated group", () => {
    const sameSymbol = ctx({ exposures: [exposure({ symbol: "NQ", group: "equity_index" })] });
    expect(failed(r, candidate(), sameSymbol)).toContain("one_per_instrument");

    // MES and MNQ are the same bet
    const held = ctx({ exposures: [exposure({ symbol: "ES", group: "equity_index" })] });
    expect(failed(r, candidate(), held)).toContain("correlation");

    // gold alongside an index future is fine
    expect(failed(r, candidate(), ctx({ exposures: [exposure()] }))).toEqual([]);
  });

  it("counts positions the engine did not open", () => {
    const foreign = ctx({
      exposures: [exposure({ symbol: "NQ", group: "equity_index", managed: false })],
    });
    const d = r.checkEntry(candidate(), MNQ, foreign);
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain("not opened by the engine");
  });

  it("caps concurrent positions", () => {
    const two = ctx({
      exposures: [exposure(), exposure({ symbol: "CL", group: "energy" })],
    });
    expect(failed(r, candidate(), two)).toContain("position_count");
  });

  it("rejects stops tighter than the instrument floor", () => {
    expect(failed(r, candidate({ riskTicks: 10 }))).toContain("stop_distance");
    expect(failed(r, candidate({ riskTicks: 12 }), ctx(), MES)).not.toContain("stop_distance");
  });
});

describe("consistency rule", () => {
  it("caps a Combine day at a margin under 55% of the profit target", () => {
    const r = engine();
    expect(r.dayProfitCap).toBeCloseTo(0.8 * 0.55 * 3000, 6); // $1,320
    r.recordClose(1300, NOW);
    expect(failed(r)).not.toContain("consistency");
    r.recordClose(30, NOW);
    expect(failed(r)).toContain("consistency");
  });

  it("raises the profit target when the best day is too large", () => {
    const r = engine();
    r.state.bestDayProfit = 1800;
    // 1800 / 0.55
    expect(r.effectiveProfitTarget).toBeCloseTo(3272.73, 2);
  });

  it("stands down once the objective is met", () => {
    const r = engine();
    r.state.balance = 53_000;
    r.state.dayStartBalance = 53_000;
    r.state.bestDayProfit = 1000;
    r.state.daysTraded = 4;
    expect(r.objectiveMet).toBe(true);
    expect(failed(r)).toContain("objective");
  });

  it("does not count a Combine as passed in fewer than two trading days", () => {
    const r = engine();
    r.state.balance = 53_000;
    r.state.bestDayProfit = 1000;
    r.state.daysTraded = 1;
    expect(r.objectiveMet).toBe(false);
    r.state.tradesToday = 1; // today is the second
    expect(r.objectiveMet).toBe(true);
  });

  it("does not count the objective as met while the best day breaches consistency", () => {
    const r = engine();
    r.state.balance = 53_000;
    r.state.bestDayProfit = 2000; // needs 3,636
    expect(r.objectiveMet).toBe(false);
  });

  it("sizes the day cap on the Consistency path from profit since the last payout", () => {
    const r = engine("xfa", 50_000, {}, { payoutPath: "consistency" });
    expect(r.dayProfitCap).toBe(500); // 25% of MLL while there is no prior profit
    r.state.cycleProfit = 3000;
    // 0.8 * (0.4/0.6) * 3000
    expect(r.dayProfitCap).toBeCloseTo(1600, 6);
  });

  it("does not cap a day on the Standard path, which has no consistency target", () => {
    const r = engine("xfa", 50_000, {}, { payoutPath: "standard" });
    expect(r.dayProfitCap).toBe(Infinity);
    r.state.dayRealized = 5000;
    expect(failed(r)).not.toContain("consistency");
  });

  it("has no cap on a practice account", () => {
    expect(engine("practice").dayProfitCap).toBe(Infinity);
  });
});

describe("compliance checks in live mode", () => {
  it("blocks live orders while a VPN is connected", () => {
    const r = engine();
    expect(failed(r, candidate(), ctx({ mode: "live", vpnActive: true }))).toContain("vpn");
    expect(failed(r, candidate(), ctx({ mode: "live", vpnActive: false }))).toEqual([]);
  });

  it("does not apply the VPN check to paper trading", () => {
    expect(failed(engine(), candidate(), ctx({ mode: "paper", vpnActive: true }))).toEqual([]);
  });

  it("requires daily arming when configured, and the arm expires with the day", () => {
    const r = engine("combine", 50_000, { REQUIRE_DAILY_ARM: "true" });
    const live = ctx({ mode: "live" });
    expect(failed(r, candidate(), live)).toContain("armed");
    r.arm(NOW);
    expect(failed(r, candidate(), live)).toEqual([]);

    const tomorrow = utc("2026-09-30T15:00:00Z");
    r.rollover(tomorrow);
    expect(failed(r, candidate(), ctx({ mode: "live", now: tomorrow }))).toContain("armed");
  });
});

describe("monitor", () => {
  it("does nothing on a normal bar", () => {
    expect(engine().monitor(NOW, true)).toEqual([]);
  });

  it("flattens before the hard close", () => {
    const r = engine();
    // 14:59 CT: 11 min to close
    expect(r.monitor(utc("2026-09-29T19:59:00Z"), true)).toEqual([]);
    // 15:00 CT: 10 min to close
    const actions = r.monitor(utc("2026-09-29T20:00:00Z"), true);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.type).toBe("flatten_all");
  });

  it("does not flatten when there is nothing open", () => {
    expect(engine().monitor(utc("2026-09-29T20:05:00Z"), false)).toEqual([]);
  });

  it("flattens anything still open while the market is closed", () => {
    const actions = engine().monitor(utc("2026-09-29T21:00:00Z"), true);
    expect(actions[0]).toMatchObject({ type: "flatten_all" });
  });

  it("flattens and halts for the day at the daily loss budget", () => {
    const r = engine();
    r.setUnrealized(-500);
    const actions = r.monitor(NOW, true);
    expect(actions.map((a) => a.type)).toEqual(["flatten_all", "halt"]);
    expect(actions[1]).toMatchObject({ untilNextDay: true });
  });

  it("flattens and halts indefinitely at the cushion margin", () => {
    const r = engine();
    r.state.dayStartCushion = 10_000;
    r.setUnrealized(-1500);
    const actions = r.monitor(NOW, true);
    expect(actions.map((a) => a.type)).toEqual(["flatten_all", "halt"]);
    expect(actions[1]).toMatchObject({ untilNextDay: false });
  });

  it("keeps asking to flatten until positions are actually closed", () => {
    const r = engine();
    r.setUnrealized(-500);
    r.halt("Daily loss", true);
    expect(r.monitor(NOW, true).map((a) => a.type)).toEqual(["flatten_all"]);
    expect(r.monitor(NOW, false)).toEqual([]);
  });

  it("clears a day halt at the next session but keeps an indefinite one", () => {
    const day = engine();
    day.halt("Daily loss", true);
    day.rollover(utc("2026-09-30T15:00:00Z"));
    expect(day.state.halted).toBe(false);

    const hard = engine();
    hard.halt("Kill switch", false);
    hard.rollover(utc("2026-09-30T15:00:00Z"));
    expect(hard.state.halted).toBe(true);
  });
});

describe("config safety", () => {
  it("uses simulated fills unless real orders are asked for", () => {
    // Which setups become orders in live mode is decided per account; see production.ts.
    expect(config().mode).toBe("paper");
    expect(config({ TRADING_MODE: "live" }).mode).toBe("live");
    expect(config({ FEED: "sim" }).mode).toBe("paper");
  });

  it("stays on paper when told to", () => {
    expect(config({ TRADING_MODE: "paper" }).mode).toBe("paper");
  });

  it("ignores the legacy SIMULATE flag", () => {
    expect(config({ SIMULATE: "false" }).mode).toBe("paper");
    expect(config({ TRADING_MODE: "live", SIMULATE: "true" }).mode).toBe("live");
    expect(config({ FEED: "sim", SIMULATE: "false" }).mode).toBe("paper");
  });

  it("chooses no markets and no example strategies for the user", () => {
    expect(config().symbols).toEqual([]);
    expect(config().exampleStrategies).toBe(false);
    expect(config({ FEED: "sim" }).symbols.length).toBeGreaterThan(0);
    expect(config({ EXAMPLE_STRATEGIES: "true" }).exampleStrategies).toBe(true);
  });

  it("binds the dashboard to loopback by default", () => {
    expect(config().server.host).toBe("127.0.0.1");
  });

  it("rejects malformed values instead of guessing", () => {
    expect(() => config({ MAX_TRADES_PER_DAY: "lots" })).toThrow();
    expect(() => config({ TRADING_MODE: "yolo" })).toThrow();
    expect(() => config({ AUTONOMY: "full" })).toThrow();
  });
});

describe("Trading Combine: taking the pass", () => {
  const flattens = (r: RiskEngine, open = true) =>
    r.monitor(NOW, open).filter((a) => a.type === "flatten_all").map((a) => a.reason);

  it("closes an open gain that reaches the target", () => {
    const r = engine();
    r.state.balance = 52_800;
    r.state.daysTraded = 5;
    r.state.bestDayProfit = 900;
    r.state.dayRealized = 300;
    r.state.tradesToday = 1;
    r.setUnrealized(150); // 2,950: not there
    expect(flattens(r)).toEqual([]);
    r.setUnrealized(260); // 3,060, less a $40 allowance: there
    expect(flattens(r).join()).toMatch(/reaches the profit target/);
  });

  it("does not, when taking the gain would make the day too large and raise the target", () => {
    const r = engine();
    r.state.balance = 51_200;
    r.state.daysTraded = 3;
    r.state.dayRealized = 0;
    r.state.tradesToday = 1;
    // Closing makes the day 1,900 and the profit 3,100, but a 1,900 day
    // raises the target to 3,455.
    r.setUnrealized(1900);
    expect(r.passWithinReach).toBe(false);
    expect(flattens(r)).toEqual([]);
  });

  it("closes what is still open once the target is reached, to keep it", () => {
    const r = engine();
    r.state.balance = 53_050;
    r.state.daysTraded = 5;
    r.state.bestDayProfit = 1000;
    r.setUnrealized(-30);
    expect(flattens(r).join()).toMatch(/Profit target reached/);
    expect(flattens(r, false)).toEqual([]);
  });

  it("never applies to an Express Funded Account", () => {
    const r = engine("xfa");
    r.state.balance = 9000;
    r.setUnrealized(500);
    expect(flattens(r)).toEqual([]);
  });
});

describe("Express Funded: winning days", () => {
  const xfa = () => {
    const r = engine("xfa", 50_000, {}, { payoutPath: "standard" });
    r.state.balance = 2500;
    r.state.dayStartBalance = 2500;
    r.state.dayStartCushion = 2500;
    r.state.lossFloor = 0;
    return r;
  };

  it("risks only what is above $150 once the day is a winning day", () => {
    const r = xfa();
    r.state.dayRealized = 260;
    r.state.balance = 2760;
    expect(r.winningDayRoom).toBe(110);
    // 80 ticks + 2 of slippage at $0.50, plus fees: $42.22 a contract
    const d = r.checkEntry(candidate(), MNQ, ctx());
    expect(d.allowed).toBe(true);
    expect(d.qty).toBe(2);
    expect(d.riskUsd).toBeLessThanOrEqual(110);
  });

  it("stops for the day when another trade could undo a winning day", () => {
    const r = xfa();
    r.state.dayRealized = 205;
    r.state.balance = 2705;
    expect(r.winningDayRoom).toBe(55);
    // 160 ticks risks $82.22 a contract, more than the $55 above the mark
    expect(failed(r, candidate({ riskTicks: 160 }))).toContain("winning_day");
  });

  it("leaves a day alone until it is comfortably past the mark", () => {
    const r = xfa();
    r.state.dayRealized = 180; // past $150 but inside the $50 buffer
    expect(r.winningDayRoom).toBe(Infinity);
    expect(failed(r)).toEqual([]);
  });

  it("does not apply on the Consistency path, where winning days do not count", () => {
    const r = engine("xfa", 50_000, {}, { payoutPath: "consistency" });
    r.state.balance = 2500;
    r.state.lossFloor = 0;
    r.state.dayRealized = 300;
    expect(r.winningDayRoom).toBe(Infinity);
  });
});

describe("payouts", () => {
  it("takes the money out without counting it as a loss, and moves the loss limit to $0", () => {
    const r = engine("xfa");
    r.state.balance = 1500;
    r.state.dayStartBalance = 1300;
    r.state.dayRealized = 200;
    r.state.lossFloor = -500;
    r.state.cycleProfit = 1300;

    r.recordPayout(700, NOW);
    expect(r.state.balance).toBe(800);
    expect(r.state.dayRealized).toBe(200);
    expect(r.dayPnl).toBe(200);
    expect(r.state.lossFloor).toBe(0);
    expect(r.cushion).toBe(800);
    expect(r.state.cycleProfit).toBe(0);
    expect(r.state.payouts).toBe(1);
  });

  it("keeps the loss limit at $0 afterwards, whatever the balance does", () => {
    const r = engine("xfa");
    r.state.balance = 3000;
    r.state.lossFloor = 0;
    r.recordPayout(1500, NOW);
    r.state.tradesToday = 1;
    r.recordClose(-400, NOW);
    r.rollover(NOW + 86_400_000);
    expect(r.state.lossFloor).toBe(0);
    expect(r.cushion).toBe(1100);
  });

  it("does not count the day a payout is requested toward the next one", () => {
    const r = engine("xfa");
    r.state.balance = 3000;
    r.state.lossFloor = 0;
    r.recordPayout(1000, NOW);
    r.state.tradesToday = 2;
    r.recordClose(300, NOW);
    r.rollover(NOW + 86_400_000);
    expect(r.state.cycleProfit).toBe(0);

    r.state.tradesToday = 1;
    r.recordClose(250, NOW + 86_400_000);
    r.rollover(NOW + 2 * 86_400_000);
    expect(r.state.cycleProfit).toBe(250);
  });
});

describe("position limits by product", () => {
  it("counts a Micro Bitcoin as a full contract", () => {
    const r = engine("combine", 50_000, { MAX_MINI_EQUIVALENTS: "5" });
    expect(r.maxContracts(MBT, { blackout: false, sizeCap: false })).toBe(5);
    expect(r.maxContracts(MNQ, { blackout: false, sizeCap: false })).toBe(50);
  });

  it("sizes Micro Bitcoin by the position limit when the budget would allow more", () => {
    const r = engine(); // the engine's own cap of 2 mini-equivalents
    const d = r.checkEntry(
      candidate({ symbol: "BTC", riskTicks: 60 }),
      MBT,
      ctx({ sizeFactor: 1 })
    );
    // $120 would buy three at $33.82 each
    expect(d.allowed).toBe(true);
    expect(d.qty).toBe(2);
  });

  it("holds a restricted product to Topstep's ceiling in a Combine", () => {
    const r = engine("combine", 50_000, { MAX_MINI_EQUIVALENTS: "5" });
    expect(r.maxContracts(MCL, { blackout: false, sizeCap: false })).toBe(30);
    expect(r.maxContracts(MGC, { blackout: false, sizeCap: false })).toBe(30);
  });

  it("scales a restricted product on its own plan in an Express Funded Account", () => {
    const r = engine("xfa");
    const none = { blackout: false, sizeCap: false };
    // The account allows 2 lots, but crude and gold only 1 until $2,000
    expect(r.maxContracts(MNQ, none)).toBe(20);
    expect(r.maxContracts(MCL, none)).toBe(10);
    expect(r.maxContracts(MGC, none)).toBe(10);
    r.state.dayStartBalance = 2500;
    expect(r.maxContracts(MCL, none)).toBe(20); // now the engine's own cap
  });

  it("says which limit capped the size", () => {
    const r = engine("xfa", 50_000, { RISK_PER_TRADE_PCT: "0.1" });
    r.state.balance = 1000;
    r.state.dayStartBalance = 1000;
    r.state.lossFloor = -1000;
    // $200 would buy twelve at $15.72 each
    const d = r.checkEntry(candidate({ symbol: "CL", riskTicks: 12 }), MCL, ctx());
    expect(d.qty).toBe(10);
    expect(d.checks.find((c) => c.name === "size")?.detail).toMatch(/Topstep's limit of 10 on MCL/);
  });

  it("can be overridden when Topstep changes a ceiling", () => {
    const r = engine("combine", 50_000, { MAX_MINI_EQUIVALENTS: "5" }, { productLimits: { MCL: 5 } });
    expect(r.maxContracts(MCL, { blackout: false, sizeCap: false })).toBe(5);
    expect(r.maxContracts(MGC, { blackout: false, sizeCap: false })).toBe(50);
  });

  it("caps micros around a CPI release and refuses minis", () => {
    const r = engine("combine", 50_000, { MAX_MINI_EQUIVALENTS: "5" });
    const cpi = { blackout: false, sizeCap: true, event: "CPI m/m", minutesUntil: 20 };
    expect(r.maxContracts(MNQ, cpi)).toBe(3);
    expect(r.maxContracts(contractSpec("NQ"), cpi)).toBe(0);
    // Energy is not restricted by the release; the engine's news cap still applies
    expect(r.maxContracts(MCL, cpi)).toBe(25);
    const other = { blackout: false, sizeCap: true, event: "Non-Farm Payrolls" };
    expect(r.maxContracts(MNQ, other)).toBe(25);
  });
});

describe("positions too large for a release", () => {
  // Positions are held in contracts, which the broker names by their roots.
  const instruments = new Map([MNQ, MGC, MCL].map((i) => [i.root, i]));

  it("closes what is above the limit before the release, and leaves the rest", () => {
    const r = engine("xfa"); // 2 lots; half of that into news
    const news = { blackout: true, sizeCap: true, event: "FOMC Statement", minutesUntil: 8 };
    const out = r.newsReductions(
      [
        exposure({ symbol: "MNQ", market: "NQ", group: "equity_index", qty: 15 }),
        exposure({ symbol: "MGC", market: "GC", group: "metals", qty: 8 }),
      ],
      instruments,
      () => news
    );
    expect(out.map((o) => o.symbol)).toEqual(["NQ"]);
    expect(out[0]?.reason).toMatch(/15 MNQ is above the 10 allowed into FOMC Statement/);
  });

  it("applies the CPI cap to what is already held", () => {
    const r = engine();
    const out = r.newsReductions(
      [exposure({ symbol: "MNQ", market: "NQ", group: "equity_index", qty: 5 })],
      instruments,
      () => ({ blackout: true, sizeCap: true, event: "Core CPI m/m", minutesUntil: 4 })
    );
    expect(out.map((o) => o.symbol)).toEqual(["NQ"]);
  });

  it("does nothing once the release is out, or to positions it did not open", () => {
    const r = engine("xfa");
    const after = { blackout: true, sizeCap: true, event: "FOMC Statement", minutesUntil: -2 };
    const big = exposure({ symbol: "MNQ", market: "NQ", group: "equity_index", qty: 15 });
    expect(r.newsReductions([big], instruments, () => after)).toEqual([]);
    const before = { ...after, minutesUntil: 5 };
    expect(r.newsReductions([{ ...big, managed: false }], instruments, () => before)).toEqual([]);
  });
});

describe("checks handed in from outside", () => {
  it("refuses to trade with no account selected", () => {
    const r = engine();
    expect(
      failed(r, candidate(), ctx({ account: { ok: false, detail: "No account is selected" } }))
    ).toContain("account");
  });

  it("refuses a trade near an exchange price limit", () => {
    const r = engine();
    const near = { ok: false, moved: 0.051, allowed: 0.045, detail: "5.1% from the prior settlement" };
    expect(failed(r, candidate(), ctx({ priceLimit: near }))).toContain("price_limit");
  });

  it("refuses a trade opposite a position in another account", () => {
    const r = engine();
    const d = r.checkEntry(
      candidate(),
      MNQ,
      ctx({ hedge: { ok: false, detail: "50KTC-OTHER is short 2 MNQ" } })
    );
    expect(d.allowed).toBe(false);
    expect(d.reason).toMatch(/50KTC-OTHER is short 2 MNQ/);
  });
});

describe("taking on another account", () => {
  it("swaps rules and state in place, so holders of either follow", () => {
    const r = engine();
    const state = r.state;
    r.state.tradesToday = 3;
    const rules = rulesFor("xfa", 100_000, { payoutPath: "consistency" });
    r.adopt(rules, initialAccountState(rules, NOW));

    expect(r.state).toBe(state);
    expect(r.state.tradesToday).toBe(0);
    expect(r.state.balance).toBe(0);
    expect(r.state.lossFloor).toBe(-3000);
    expect(r.rules.payout?.cap).toBe(4000);
    expect(r.objectiveMet).toBe(false);
  });
});

describe("a market with its own hours", () => {
  const HE = getInstrument("HE");
  const hogs = (over: Partial<Candidate> = {}) => candidate({ symbol: "HE", entry: 90, stop: 89.5, target: 91, riskTicks: 20, ...over });
  const at = (iso: string) => ctx({ now: utc(iso) });
  const session = (iso: string) => engine().checkEntry(hogs(), HE, at(iso)).checks.find((c) => c.name === "session");

  it("takes entries only inside them", () => {
    // Lean hogs trade 08:30 to 13:05 CT and are flat by 13:00.
    expect(session("2026-09-29T15:00:00Z")?.ok).toBe(true); // 10:00 CT
    expect(session("2026-09-29T08:00:00Z")).toMatchObject({ ok: false, detail: "HE is outside its trading hours, or it is a holiday" }); // 03:00 CT
    expect(session("2026-09-29T17:40:00Z")).toMatchObject({ ok: false, detail: "20 min to the hard close; no new entries" }); // 12:40 CT
    expect(session("2026-09-29T19:00:00Z")?.ok).toBe(false); // 14:00 CT: closed, though the account's day runs on
    // The Nasdaq at the same moments goes by the account's hours
    const nq = (iso: string) => engine().checkEntry(candidate(), MNQ, at(iso)).checks.find((c) => c.name === "session");
    expect(nq("2026-09-29T08:00:00Z")?.ok).toBe(true);
    expect(nq("2026-09-29T19:00:00Z")?.ok).toBe(true);
  });

  it("has a position closed before its own close, and leaves other markets alone", () => {
    const r = engine();
    expect(r.marketClosing(utc("2026-09-29T15:00:00Z"), HE)).toBeNull(); // 10:00 CT
    expect(r.marketClosing(utc("2026-09-29T17:51:00Z"), HE)).toBe("HE closes for the day in 9 min"); // 12:51 CT
    expect(r.marketClosing(utc("2026-09-29T18:30:00Z"), HE)).toBe("HE is outside its trading hours"); // 13:30 CT
    expect(r.marketClosing(utc("2026-09-29T18:30:00Z"), MNQ)).toBeNull();
    // Corn runs fifteen minutes longer than the hogs
    expect(r.marketClosing(utc("2026-09-29T17:51:00Z"), getInstrument("ZC"))).toBeNull();
    expect(r.marketClosing(utc("2026-09-29T18:06:00Z"), getInstrument("ZC"))).toBe("ZC closes for the day in 9 min"); // 13:06 CT
  });
});

describe("a size that ticks more coarsely than its market", () => {
  it("carries the euro in micros on the coarser grid, and prices the full size in its own finer ticks", () => {
    const micro = getInstrument("6E");
    const whole = wholeOf("6E")!;
    expect(micro).toMatchObject({ root: "M6E", tickSize: 0.0001, tickValue: 1.25, minStopTicks: 10 });
    expect(whole).toMatchObject({ root: "6E", tickSize: 0.00005, tickValue: 6.25, minStopTicks: 20 });
    // A 20-tick stop in the micro's ticks is 40 of the full-size contract's.
    const euro = candidate({ symbol: "6E", entry: 1.1, stop: 1.098, target: 1.104, riskTicks: 20 });
    const roomy = { MAX_RISK_PER_TRADE_USD: "5000", RISK_PER_TRADE_PCT: "0.5", DAILY_LOSS_PCT_OF_CUSHION: "1", MAX_MINI_EQUIVALENTS: "10" };
    const inMicros = engine("combine", 150_000, { ...roomy, PREFER_MINI: "false" }).checkEntry(euro, micro, ctx({ vehicle: whole }));
    expect(inMicros.vehicle).toBe("M6E");
    expect(inMicros.riskUsd).toBeCloseTo(inMicros.qty * (22 * 1.25 + 1), 2);
    const inWhole = engine("combine", 150_000, roomy).checkEntry(euro, micro, ctx({ vehicle: whole }));
    expect(inWhole.vehicle).toBe("6E");
    expect(inWhole.riskUsd).toBeCloseTo(inWhole.qty * (44 * 6.25 + 4.22), 2);
  });
});
