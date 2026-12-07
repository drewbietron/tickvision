import { describe, expect, it } from "bun:test";
import { seededRng } from "../core/random";
import type { Bar } from "../core/types";
import { checkPriceLimit, priorSettlement, rangeOfLastHour } from "./priceLimits";
import {
  combineStatus,
  cycleDays,
  isLocked,
  payoutStatus,
  programStatus,
  type DayResult,
  type PayoutRecord,
  type ProgramInput,
} from "./program";
import {
  cpiContractCap,
  hedgeKey,
  isCpi,
  oppositeElsewhere,
  parseProductLimits,
  payoutRulesFor,
  productMaxContracts,
  rulesFor,
  type HeldElsewhere,
} from "./rules";
import { advisePath, adviseReserve, simulatePath } from "./simulate";

const utc = (iso: string) => Date.parse(iso);
// Tuesday 2026-09-29. Central Time is UTC-5.
const MORNING = utc("2026-09-29T15:00:00Z"); // 10:00 CT
const LOCKED = utc("2026-09-29T21:30:00Z"); // 16:30 CT
const EVENING = utc("2026-09-29T22:30:00Z"); // 17:30 CT, the next trading day

const day = (d: string, pnl: number, trades = 2): DayResult => ({ day: d, pnl, trades });
const payout = (d: string, amount: number, after: number, t = utc(`${d}T20:00:00Z`)): PayoutRecord => ({
  t,
  day: d,
  amount,
  balanceBefore: after + amount,
  balanceAfter: after,
  source: "recorded",
});

const input = (over: Partial<ProgramInput> = {}): ProgramInput => ({
  rules: rulesFor("xfa", 50_000),
  now: MORNING,
  balance: 0,
  lossFloor: -2000,
  days: [],
  payouts: [],
  reserve: 2000,
  ...over,
});

describe("payout rules", () => {
  it("matches the published caps by path and size", () => {
    expect(payoutRulesFor(50_000, "standard").cap).toBe(2000);
    expect(payoutRulesFor(100_000, "standard").cap).toBe(3000);
    expect(payoutRulesFor(150_000, "standard").cap).toBe(5000);
    expect(payoutRulesFor(50_000, "consistency").cap).toBe(3000);
    expect(payoutRulesFor(100_000, "consistency").cap).toBe(4000);
    expect(payoutRulesFor(150_000, "consistency").cap).toBe(6000);
  });

  it("doubles the cap for a Combine bought with a Daily Loss Limit", () => {
    expect(payoutRulesFor(50_000, "standard", true).cap).toBe(4000);
    expect(payoutRulesFor(150_000, "consistency", true).cap).toBe(12_000);
  });

  it("asks for five winning days on one path and three trading days on the other", () => {
    expect(payoutRulesFor(50_000, "standard")).toMatchObject({
      winningDaysRequired: 5,
      winningDayUsd: 150,
      tradingDaysRequired: null,
      consistencyPct: null,
      minimum: 125,
      split: 0.9,
      shareOfBalance: 0.5,
    });
    expect(payoutRulesFor(50_000, "consistency")).toMatchObject({
      winningDaysRequired: null,
      tradingDaysRequired: 3,
      consistencyPct: 0.4,
    });
  });

  it("has no payout rules outside an Express Funded Account", () => {
    expect(rulesFor("combine", 50_000).payout).toBeNull();
    expect(rulesFor("practice", 50_000).payout).toBeNull();
  });
});

describe("product limits", () => {
  it("has none for a product Topstep has not restricted", () => {
    expect(productMaxContracts(rulesFor("combine", 50_000), "MNQ", 0.1, 0)).toBe(Infinity);
    expect(productMaxContracts(rulesFor("xfa", 50_000), "MBT", 1, 0)).toBe(Infinity);
  });

  it("blocks the products Topstep has blocked", () => {
    expect(productMaxContracts(rulesFor("combine", 150_000), "SI", 1, 0)).toBe(0);
  });

  it("scales restricted products with the balance in an Express Funded Account", () => {
    const r = rulesFor("xfa", 150_000);
    const crude = (balance: number) => productMaxContracts(r, "CL", 1, balance);
    expect([0, 1499, 1500, 2000, 3000, 4500].map(crude)).toEqual([1, 1, 2, 3, 6, 9]);
    const micro = (balance: number) => productMaxContracts(r, "MCL", 0.1, balance);
    expect([0, 1500, 2000, 4500].map(micro)).toEqual([10, 20, 30, 90]);
  });

  it("reads an override, and rejects one it cannot read", () => {
    expect(parseProductLimits("MCL:30, mgc:20")).toEqual({ MCL: 30, MGC: 20 });
    expect(parseProductLimits("none")).toEqual({});
    expect(parseProductLimits(undefined)).toBeUndefined();
    expect(parseProductLimits("  ")).toBeUndefined();
    expect(() => parseProductLimits("MCL=30")).toThrow(/SYMBOL:CONTRACTS/);
    expect(() => parseProductLimits("MCL:-1")).toThrow();
  });

  it("knows which releases and products the CPI restriction covers", () => {
    expect(isCpi("CPI m/m")).toBe(true);
    expect(isCpi("Core CPI y/y")).toBe(true);
    expect(isCpi("Consumer Price Index")).toBe(true);
    expect(isCpi("Non-Farm Employment Change")).toBe(false);
    expect(isCpi(undefined)).toBe(false);

    const r = rulesFor("combine", 100_000);
    expect(cpiContractCap(r, "MES")).toBe(6);
    expect(cpiContractCap(r, "ES")).toBe(0);
    expect(cpiContractCap(r, "GC")).toBe(0);
    expect(cpiContractCap(r, "MCL")).toBeNull();
    expect(cpiContractCap(r, "MBT")).toBeNull();
  });
});

describe("hedging across accounts", () => {
  const held = (root: string, side: "long" | "short", size = 1): HeldElsewhere => ({
    accountName: "50KTC-OTHER",
    root,
    side,
    size,
  });

  it("groups a mini with its micro", () => {
    expect(hedgeKey("MNQ", "underlying")).toBe(hedgeKey("NQ", "underlying"));
    expect(hedgeKey("MNQ", "underlying")).not.toBe(hedgeKey("MES", "underlying"));
  });

  it("groups correlated products when asked to", () => {
    expect(hedgeKey("MNQ", "family")).toBe(hedgeKey("ES", "family"));
    expect(hedgeKey("MGC", "family")).toBe(hedgeKey("SIL", "family"));
    expect(hedgeKey("MBT", "family")).toBe(hedgeKey("MET", "family"));
    expect(hedgeKey("MCL", "family")).not.toBe(hedgeKey("NG", "family"));
    expect(hedgeKey("MNQ", "family")).not.toBe(hedgeKey("MGC", "family"));
  });

  it("groups a product it does not know only with itself", () => {
    expect(hedgeKey("XYZ", "family")).toBe("XYZ");
    expect(oppositeElsewhere("XYZ", "long", [held("XYZ", "short")], "family")).not.toBeNull();
    expect(oppositeElsewhere("MNQ", "long", [held("XYZ", "short")], "family")).toBeNull();
  });

  it("finds an opposite position, and not one on the same side", () => {
    expect(oppositeElsewhere("MNQ", "long", [held("MNQ", "short")], "underlying")?.root).toBe("MNQ");
    expect(oppositeElsewhere("MNQ", "long", [held("NQ", "short")], "underlying")?.root).toBe("NQ");
    expect(oppositeElsewhere("MNQ", "long", [held("MNQ", "long")], "underlying")).toBeNull();
    expect(oppositeElsewhere("MNQ", "long", [held("MNQ", "short", 0)], "underlying")).toBeNull();
  });

  it("counts a correlated product only under the wider scope", () => {
    const es = [held("ES", "short")];
    expect(oppositeElsewhere("MNQ", "long", es, "underlying")).toBeNull();
    expect(oppositeElsewhere("MNQ", "long", es, "family")?.root).toBe("ES");
  });
});

describe("when a day counts", () => {
  it("locks at 4:00 PM Central", () => {
    expect(isLocked("2026-09-29", MORNING)).toBe(false);
    expect(isLocked("2026-09-29", utc("2026-09-29T20:59:00Z"))).toBe(false); // 15:59 CT
    expect(isLocked("2026-09-29", utc("2026-09-29T21:00:00Z"))).toBe(true); // 16:00 CT
    expect(isLocked("2026-09-29", LOCKED)).toBe(true);
  });

  it("stays locked once the next trading day has begun", () => {
    expect(isLocked("2026-09-29", EVENING)).toBe(true);
    expect(isLocked("2026-09-30", EVENING)).toBe(false);
    expect(isLocked("2026-09-28", MORNING)).toBe(true);
  });

  it("leaves out the day a payout was requested, and everything before it", () => {
    const days = [day("2026-09-22", 300), day("2026-09-23", 200), day("2026-09-24", 250), day("2026-09-25", 100)];
    const out = cycleDays(days, [payout("2026-09-23", 500, 1000)], MORNING);
    expect(out.map((d) => d.day)).toEqual(["2026-09-24", "2026-09-25"]);
  });
});

describe("Trading Combine status", () => {
  const combine = (over: Partial<ProgramInput> = {}) =>
    combineStatus(input({ rules: rulesFor("combine", 50_000), balance: 50_000, lossFloor: 48_000, ...over }));

  it("reports what is left to pass", () => {
    const s = combine({ balance: 51_200, days: [day("2026-09-28", 700), day("2026-09-29", 500)] });
    expect(s).toMatchObject({
      baseTarget: 3000,
      target: 3000,
      targetRaised: false,
      profit: 1200,
      remaining: 1800,
      bestDay: 700,
      passed: false,
    });
    expect(s?.bestDayLimit).toBeCloseTo(1650, 6);
  });

  it("raises the target when the best day is too large", () => {
    const s = combine({ balance: 53_100, days: [day("2026-09-25", 1800), day("2026-09-28", 1300)] });
    expect(s?.target).toBeCloseTo(3272.73, 2);
    expect(s?.targetRaised).toBe(true);
    expect(s?.passed).toBe(false);
    expect(s?.remaining).toBeCloseTo(172.73, 2);
  });

  it("passes at the target, over at least two days", () => {
    const two = [day("2026-09-25", 1600), day("2026-09-28", 1450)];
    expect(combine({ balance: 53_050, days: two })?.passed).toBe(true);
    // The same profit in one day is not a pass: the day raises the target.
    const one = combine({ balance: 53_050, days: [day("2026-09-28", 3050)] });
    expect(one?.passed).toBe(false);
    expect(one?.blockers.length).toBe(2);
  });

  it("ignores days without a trade", () => {
    const s = combine({ days: [day("2026-09-28", 0, 0), day("2026-09-29", 400)] });
    expect(s?.daysTraded).toBe(1);
  });

  it("does not exist for an Express Funded Account", () => {
    expect(combineStatus(input())).toBeNull();
  });
});

describe("payout status, Standard path", () => {
  const five = [
    day("2026-09-21", 300),
    day("2026-09-22", 160),
    day("2026-09-23", -250),
    day("2026-09-24", 420),
    day("2026-09-25", 149.99),
    day("2026-09-28", 500),
  ];

  it("counts winning days of $150 or more", () => {
    const s = payoutStatus(input({ balance: 1279.99, days: five }));
    expect(s?.winningDays).toBe(4);
    expect(s?.eligible).toBe(false);
    expect(s?.blockers).toEqual(["1 more winning day of $150 or more"]);
    expect(s?.available).toBe(0);
  });

  it("does not count today until it has locked", () => {
    const days = [...five, day("2026-09-29", 600)];
    expect(payoutStatus(input({ balance: 1879.99, days, now: MORNING }))?.winningDays).toBe(4);
    expect(payoutStatus(input({ balance: 1879.99, days, now: LOCKED }))?.winningDays).toBe(5);
  });

  it("offers half the balance, up to the cap", () => {
    const days = [...five, day("2026-09-29", 600)];
    const s = payoutStatus(input({ balance: 1879.99, lossFloor: -120, days, now: LOCKED }));
    expect(s?.eligible).toBe(true);
    expect(s?.available).toBe(939);
    expect(s?.ceiling).toBe(939);

    const rich = payoutStatus(input({ balance: 9000, lossFloor: 0, days, now: LOCKED }));
    expect(rich?.available).toBe(2000);
  });

  it("recommends only what leaves the reserve in the account", () => {
    const days = [...five, day("2026-09-29", 600)];
    const thin = payoutStatus(input({ balance: 1879.99, lossFloor: -120, days, now: LOCKED }));
    expect(thin?.recommended).toBe(0);
    expect(thin?.after).toBeNull();

    const s = payoutStatus(input({ balance: 3200, lossFloor: 0, days, now: LOCKED }));
    expect(s?.available).toBe(1600);
    expect(s?.recommended).toBe(1200);
    expect(s?.youReceive).toBeCloseTo(1080, 6);
    expect(s?.after).toEqual({ balance: 2000, cushion: 2000, maxMini: 3 });
  });

  it("shows the loss limit at $0 after a payout even if it had not reached it", () => {
    const days = [...five, day("2026-09-29", 600)];
    const s = payoutStatus(
      input({ balance: 1900, lossFloor: -100, days, now: LOCKED, reserve: 1000 })
    );
    expect(s?.recommended).toBe(900);
    expect(s?.floorLocked).toBe(false);
    expect(s?.after?.cushion).toBe(1000);
  });

  it("needs the balance to be above where the last payout left it", () => {
    const after = [
      day("2026-09-22", 200),
      day("2026-09-23", 200),
      day("2026-09-24", 200),
      day("2026-09-25", 200),
      day("2026-09-28", -900),
      day("2026-09-29", 200),
    ];
    const s = payoutStatus(
      input({
        balance: 2100,
        lossFloor: 0,
        days: after,
        payouts: [payout("2026-09-21", 1000, 2200)],
        now: LOCKED,
      })
    );
    expect(s?.winningDays).toBe(5);
    expect(s?.profitSincePayout).toBe(-100);
    expect(s?.eligible).toBe(false);
    expect(s?.blockers.join()).toMatch(/\$100 below where the last payout left it/);
  });

  it("does not ask that of the first payout", () => {
    const s = payoutStatus(
      input({
        balance: 900,
        lossFloor: -1100,
        days: [300, 300, 300, 300, 300, -600].map((p, i) => day(`2026-09-2${i + 1}`, p)),
        now: LOCKED,
      })
    );
    expect(s?.eligible).toBe(true);
    expect(s?.available).toBe(450);
  });

  it("refuses a payout under the $125 minimum", () => {
    const s = payoutStatus(
      input({
        balance: 240,
        days: [150, 150, 150, 150, 150, -510].map((p, i) => day(`2026-09-2${i + 1}`, p)),
        now: LOCKED,
      })
    );
    expect(s?.winningDays).toBe(5);
    expect(s?.eligible).toBe(false);
    expect(s?.blockers.join()).toMatch(/under the \$125 minimum/);
  });

  it("starts the count again after a payout", () => {
    const s = payoutStatus(
      input({ balance: 2000, lossFloor: 0, days: five, payouts: [payout("2026-09-25", 1000, 1500)] })
    );
    expect(s?.winningDays).toBe(1);
    expect(s?.totalPaid).toBe(1000);
  });
});

describe("payout status, Consistency path", () => {
  const rules = rulesFor("xfa", 50_000, { payoutPath: "consistency" });

  it("needs three days traded and a best day within 40% of net profit", () => {
    const s = payoutStatus(
      input({
        rules,
        balance: 1500,
        lossFloor: -500,
        days: [day("2026-09-24", 500), day("2026-09-25", 600), day("2026-09-28", 400)],
      })
    );
    expect(s?.tradingDays).toBe(3);
    expect(s?.consistency).toBeCloseTo(0.4, 6);
    expect(s?.eligible).toBe(true);
    expect(s?.available).toBe(750);
    expect(s?.cap).toBe(3000);
  });

  it("says how much more is needed when one day is too large", () => {
    const s = payoutStatus(
      input({
        rules,
        balance: 1500,
        days: [day("2026-09-24", 900), day("2026-09-25", 300), day("2026-09-28", 300)],
      })
    );
    expect(s?.consistency).toBeCloseTo(0.6, 6);
    expect(s?.eligible).toBe(false);
    // 900 / 0.4 = 2,250 needed in all
    expect(s?.blockers.join()).toMatch(/60% of net profit; \$750 more on other days/);
  });

  it("counts losing days in net profit, which makes consistency harder", () => {
    const s = payoutStatus(
      input({
        rules,
        balance: 700,
        days: [day("2026-09-24", 500), day("2026-09-25", -300), day("2026-09-28", 500)],
      })
    );
    expect(s?.netProfit).toBe(700);
    expect(s?.consistency).toBeCloseTo(500 / 700, 6);
    expect(s?.eligible).toBe(false);
  });

  it("cannot be measured without a profit", () => {
    const s = payoutStatus(
      input({ rules, balance: -200, days: [day("2026-09-24", -100), day("2026-09-25", -100)] })
    );
    expect(s?.consistency).toBeNull();
    expect(s?.blockers.join()).toMatch(/1 more day with at least one trade/);
    expect(s?.blockers.join()).toMatch(/No net profit yet/);
  });

  it("does not count winning days", () => {
    const s = payoutStatus(input({ rules, balance: 900, days: [day("2026-09-25", 900)] }));
    expect(s?.winningDaysRequired).toBeNull();
  });
});

describe("the program", () => {
  it("tells you what to do once a Combine is passed", () => {
    const s = programStatus(
      input({
        rules: rulesFor("combine", 50_000),
        balance: 53_100,
        lossFloor: 50_000,
        days: [day("2026-09-25", 1600), day("2026-09-28", 1500)],
      })
    );
    expect(s.combine?.passed).toBe(true);
    expect(s.objective).toMatch(/passed/);
    expect(s.next.filter((n) => n.who === "you").length).toBe(2);
    expect(s.next.map((n) => n.what).join(" ")).toMatch(/cannot be changed/);
    expect(s.stages.map((x) => x.state)).toEqual(["current", "ahead", "ahead", "manual"]);
  });

  it("moves through the stages", () => {
    const funded = programStatus(input({ balance: 400, days: [day("2026-09-28", 400)] }));
    expect(funded.stages.map((x) => x.state)).toEqual(["done", "current", "ahead", "manual"]);

    const paid = programStatus(
      input({ balance: 1500, lossFloor: 0, payouts: [payout("2026-09-22", 1000, 1500)] })
    );
    expect(paid.stages.map((x) => x.state)).toEqual(["done", "done", "current", "manual"]);
  });

  it("always says that a call-up to Live ends what the engine can do", () => {
    const s = programStatus(input({ balance: 400 }));
    expect(s.next.find((n) => n.who === "topstep")?.what).toMatch(/cannot be declined/);
  });

  it("warns before an idle account can be closed", () => {
    const quiet = programStatus(input({ days: [day("2026-09-08", 200)] }));
    expect(quiet.inactivity).toMatchObject({ days: 21, limit: 30, warn: true });
    expect(quiet.next[0]?.what).toMatch(/No trade for 21 days/);

    const busy = programStatus(input({ days: [day("2026-09-25", 200)] }));
    expect(busy.inactivity?.warn).toBe(false);
    expect(programStatus(input({ rules: rulesFor("combine", 50_000) })).inactivity).toBeNull();
  });

  it("recommends waiting when a payout would leave too little to trade with", () => {
    const days = [200, 200, 200, 200, 200].map((p, i) => day(`2026-09-2${i + 1}`, p));
    const s = programStatus(input({ balance: 1000, lossFloor: -1000, days }));
    expect(s.payout?.eligible).toBe(true);
    expect(s.payout?.recommended).toBe(0);
    expect(s.next[0]?.what).toMatch(/Waiting is recommended; the choice is yours/);
  });
});

describe("exchange price limits", () => {
  const base = { margin: 0.005, high60: null, low60: null };

  it("stands aside 2% and a margin short of a fixed limit", () => {
    const at = (price: number) =>
      checkPriceLimit({ ...base, group: "equity_index", reference: 20_000, price });
    expect(at(20_000).ok).toBe(true);
    expect(at(20_880).ok).toBe(true); // +4.4%
    expect(at(20_920).ok).toBe(false); // +4.6%
    expect(at(19_080).ok).toBe(false); // -4.6%
    expect(at(20_920).allowed).toBeCloseTo(0.045, 9);
    expect(at(20_920).detail).toMatch(/within 2% of the 7.0% price limit/);
  });

  it("measures a dynamic limit on the last hour's range", () => {
    const at = (high60: number, low60: number, price: number) =>
      checkPriceLimit({ group: "crypto", reference: 100_000, margin: 0.005, high60, low60, price });
    expect(at(101_000, 99_000, 100_500).ok).toBe(true); // 2%
    expect(at(104_000, 96_600, 97_000).ok).toBe(true); // 7.4%
    expect(at(104_000, 96_400, 97_000).ok).toBe(false); // 7.6%
    // A price outside the recorded range widens it
    expect(at(101_000, 99_000, 92_000).ok).toBe(false);
  });

  it("does not block when it has nothing to measure from", () => {
    expect(
      checkPriceLimit({ ...base, group: "equity_index", reference: null, price: 20_000 }).ok
    ).toBe(true);
    expect(checkPriceLimit({ ...base, group: "energy", reference: 70, price: 70 }).ok).toBe(true);
  });

  const minute = (iso: string, c: number, h = c, l = c): Bar => ({
    t: utc(iso),
    o: c,
    h,
    l,
    c,
    v: 1,
  });

  it("takes the prior settlement from the last price at the settlement time", () => {
    const bars = [
      minute("2026-09-28T19:58:00Z", 20_010), // 14:58 CT Monday
      minute("2026-09-28T19:59:00Z", 20_020),
      minute("2026-09-28T20:00:00Z", 20_030), // 15:00 CT
      minute("2026-09-28T20:01:00Z", 20_090),
      minute("2026-09-29T14:00:00Z", 20_400),
    ];
    expect(priorSettlement(bars, MORNING, "equity_index")).toBe(20_030);
    // Gold settles at 12:30 CT
    expect(priorSettlement(bars, MORNING, "metals")).toBeNull();
  });

  it("uses today's settlement once it has been struck", () => {
    const bars = [
      minute("2026-09-28T20:00:00Z", 20_030),
      minute("2026-09-29T20:00:00Z", 20_500),
    ];
    expect(priorSettlement(bars, EVENING, "equity_index")).toBe(20_500);
  });

  it("looks back past the weekend", () => {
    const bars = [minute("2026-09-25T20:00:00Z", 19_900)]; // Friday
    const sunday = utc("2026-09-27T23:00:00Z"); // 18:00 CT Sunday
    expect(priorSettlement(bars, sunday, "equity_index")).toBe(19_900);
  });

  it("finds the range of the last hour and nothing older", () => {
    const bars = [
      minute("2026-09-29T13:30:00Z", 100, 140, 60), // 90 minutes ago
      minute("2026-09-29T14:10:00Z", 100, 108, 99),
      minute("2026-09-29T14:40:00Z", 100, 103, 94),
    ];
    expect(rangeOfLastHour(bars, MORNING)).toEqual({ high: 108, low: 94 });
    expect(rangeOfLastHour([], MORNING)).toBeNull();
  });
});

describe("which payout path pays more", () => {
  const opts = { size: 50_000, reserve: 2000, runs: 400, horizonDays: 60 };

  it("says so when there are too few days to tell", () => {
    const a = advisePath([100, 200, -50], opts, seededRng(1));
    expect(a.ready).toBe(false);
    expect(a.better).toBeNull();
    expect(a.note).toMatch(/3 of the 20 trading days needed/);
  });

  it("gives the same answer for the same results", () => {
    const days = Array.from({ length: 30 }, (_, i) => (i % 3 === 0 ? -180 : 260));
    const a = advisePath(days, opts, seededRng(7));
    const b = advisePath(days, opts, seededRng(7));
    expect(a).toEqual(b);
    expect(a.ready).toBe(true);
    expect(a.outcomes.map((o) => o.path)).toEqual(["standard", "consistency"]);
  });

  it("pays nothing, on either path, to results that lose money", () => {
    const days = Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? -300 : 200));
    const a = advisePath(days, opts, seededRng(3));
    expect(a.outcomes.every((o) => o.closedRate > 0.85)).toBe(true);
    expect(a.outcomes.every((o) => o.meanPaid < 50)).toBe(true);
    expect(a.better).toBeNull();
    expect(a.note).toMatch(/The results have to improve/);
  });

  it("names no path when a payout is reached less than half the time", () => {
    const days = Array.from({ length: 40 }, (_, i) => (i % 2 ? 200 : -170));
    const a = advisePath(days, opts, seededRng(5));
    expect(Math.max(...a.outcomes.map((o) => o.paidRate))).toBeLessThan(0.5);
    expect(a.better).toBeNull();
  });

  it("favors the Consistency path for steady results, which it pays sooner and more", () => {
    // Steady days just under the winning-day mark, which the Standard path cannot count
    const days = Array.from({ length: 30 }, (_, i) => (i % 5 === 0 ? -60 : 140));
    const a = advisePath(days, opts, seededRng(11));
    const [standard, consistency] = a.outcomes;
    expect(standard?.meanPaid).toBe(0);
    expect(consistency?.meanPaid).toBeGreaterThan(1000);
    expect(a.better).toBe("consistency");
  });

  it("favors the Standard path when a rare day dwarfs the rest", () => {
    // Every day is a winning day, but one so large keeps consistency out of reach
    const days = Array.from({ length: 30 }, (_, i) => (i === 0 ? 5000 : 150));
    const sizing = { pctOfCushion: 0.06, maxUsd: 200, haltBelow: 500 };
    const a = advisePath(days, { ...opts, runs: 1500, sizing }, seededRng(5));
    const [standard, consistency] = a.outcomes;
    expect(standard?.meanPaid ?? 0).toBeGreaterThan((consistency?.meanPaid ?? 0) * 1.2);
    expect(a.better).toBe("standard");
  });

  it("finds little between the paths on ordinary results", () => {
    const days = Array.from({ length: 40 }, (_, i) => (i % 20 < 11 ? 260 : -180));
    const a = advisePath(days, { ...opts, runs: 2000 }, seededRng(5));
    expect(a.better).toBeNull();
    expect(a.note).toMatch(/about the same/);
  });

  it("never pays out more than the cap at once, nor below the reserve", () => {
    const o = simulatePath([900], "standard", { ...opts, runs: 50 }, seededRng(2));
    // 60 days of +900: eligible every fifth day, capped at $2,000 each time
    expect(o.closedRate).toBe(0);
    expect(o.meanPayouts).toBe(12);
    expect(o.meanPaid).toBeCloseTo(12 * 2000 * 0.9, 6);
    expect(o.medianDaysToFirst).toBe(5);
  });
});

describe("how much to leave in the account", () => {
  const sizing = { pctOfCushion: 0.06, maxUsd: 200, haltBelow: 500 };
  const opts = { size: 50_000, runs: 600, horizonDays: 120, sizing };
  const good = Array.from({ length: 40 }, (_, i) => (i % 20 < 12 ? 260 : -180));

  it("says so when there are too few days to tell", () => {
    const a = adviseReserve([100, 200], "standard", opts, seededRng(1));
    expect(a.ready).toBe(false);
    expect(a.best).toBeNull();
  });

  it("tries each reserve on the same results and names the one that paid most", () => {
    const a = adviseReserve(good, "standard", opts, seededRng(9));
    expect(a.ready).toBe(true);
    expect(a.outcomes.map((o) => o.reserve)).toEqual([500, 1000, 1500, 2000, 3000, 4000]);
    const top = Math.max(...a.outcomes.map((o) => o.meanPaid));
    const chosen = a.outcomes.find((o) => o.reserve === a.best);
    expect(chosen?.meanPaid).toBeGreaterThanOrEqual(top * 0.95);
    expect(a.note).toMatch(/paid most over 120 trading days/);
  });

  it("loses the account more often the less is left in it", () => {
    const a = adviseReserve(good, "standard", { ...opts, runs: 2000 }, seededRng(9));
    const closed = a.outcomes.map((o) => o.closedRate);
    expect(closed[0]).toBeGreaterThan(closed[3] as number);
  });

  it("names none when the results do not pay", () => {
    const bad = Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? -300 : 200));
    const a = adviseReserve(bad, "standard", opts, seededRng(3));
    expect(a.best).toBeNull();
  });

  it("makes smaller days when there is less room, which slows what follows a payout", () => {
    const steady = [300];
    const base = { size: 50_000, reserve: 1000, runs: 20, horizonDays: 60 };
    const full = simulatePath(steady, "standard", base, seededRng(1));
    const sized = simulatePath(steady, "standard", { ...base, sizing }, seededRng(1));
    expect(sized.meanPaid).toBeLessThan(full.meanPaid);
  });

  it("counts an account as lost once the engine would stop trading it", () => {
    // Five days of $150 make $750. A payout of $250 leaves $500, which is
    // the engine's own safety margin, so it trades no further.
    const o = simulatePath([150], "standard", { size: 50_000, reserve: 500, runs: 20, horizonDays: 60, sizing }, seededRng(1));
    expect(o.closedRate).toBe(1);
    expect(o.meanPayouts).toBe(1);
  });
});
