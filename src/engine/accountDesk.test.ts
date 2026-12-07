import { beforeEach, describe, expect, it } from "bun:test";
import { SimClock } from "../core/clock";
import { loadConfig, type AppConfig } from "../core/config";
import { getInstrument } from "../core/instruments";
import { Logger } from "../core/logger";
import { tradingDay } from "../core/time";
import { err, ok, type Bar, type InstrumentSpec, type Result } from "../core/types";
import {
  describeAccount,
  FixedDirectory,
  type AccountDirectory,
  type AccountOption,
} from "../execution/accounts";
import type { Broker, BrokerAccount } from "../execution/broker";
import { PaperBroker } from "../execution/paperBroker";
import { initialAccountState, RiskEngine } from "../risk/riskEngine";
import { KvStore, openDb, type Db } from "../storage/db";
import { Journal } from "../storage/journal";
import { rulesFor, type HeldElsewhere } from "../topstep/rules";
import { AccountDesk } from "./accountDesk";

// Tuesday 2026-09-29, 10:00 CT
const NOW = Date.parse("2026-09-29T15:00:00Z");
const DAY = 86_400_000;

const COMBINE = describeAccount({ id: "101", name: "50KTC-V2-11111-001", balance: 50_000, canTrade: true });
const FUNDED = describeAccount({ id: "202", name: "EXPRESS-V2-50K-202", balance: 0, canTrade: true });
const OTHER = describeAccount({ id: "303", name: "100KTC-V2-33333-003", balance: 100_000, canTrade: true });
const PRACTICE = describeAccount({ id: "404", name: "PRAC-V2-404", balance: 150_000, canTrade: true });
const LIVE = describeAccount({ id: "505", name: "LIVE-FUNDED-505", balance: 20_000, canTrade: true });

interface World {
  desk: AccountDesk;
  risk: RiskEngine;
  journal: Journal;
  kv: KvStore;
  broker: Broker;
  clock: SimClock;
  db: Db;
  held: HeldElsewhere[];
  state: { busy: boolean; directoryDown: boolean };
}

function world(
  opts: {
    accounts?: AccountOption[];
    env?: Record<string, string>;
    db?: Db;
    startAccount?: string;
    /** Ids the engine may trade. Left out, every account given is allowed. */
    allowed?: string[] | null;
    broker?: (w: { kv: KvStore; clock: SimClock; instruments: Map<string, InstrumentSpec> }) => Broker;
  } = {}
): World {
  const config: AppConfig = loadConfig({ FEED: "sim", ...opts.env });
  const clock = new SimClock(NOW);
  const db = opts.db ?? openDb(":memory:");
  const kv = new KvStore(db, () => clock.now());
  const journal = new Journal(db, clock);
  const instruments = new Map<string, InstrumentSpec>(
    ["NQ", "GC", "BTC"].map((s) => [s, getInstrument(s)])
  );
  // In these tests each market's bars stand under its own name, as its one contract.
  for (const spec of instruments.values()) {
    if (journal.rolls(spec.symbol).length === 0) {
      journal.setRolls(spec.symbol, [{ t: 0, from: null, to: spec.symbol, offset: 0 }]);
    }
  }
  const rules = rulesFor("combine", 50_000);
  const risk = new RiskEngine(rules, config.risk, config.compliance, initialAccountState(rules, NOW));
  const broker =
    opts.broker?.({ kv, clock, instruments }) ??
    new PaperBroker(instruments, kv, clock, { startingBalance: rules.startingBalance });

  const held: HeldElsewhere[] = [];
  const state = { busy: false, directoryDown: false };
  const accounts = opts.accounts ?? [COMBINE, FUNDED, OTHER];
  const fixed = new FixedDirectory(accounts, () => held);
  const directory: AccountDirectory = {
    list: () => fixed.list(),
    positionsElsewhere: async (id) =>
      state.directoryDown ? err("Position search: timeout") : fixed.positionsElsewhere(id),
  };

  const desk = new AccountDesk({
    config,
    clock,
    kv,
    journal,
    broker,
    directory,
    allowedAccounts: opts.allowed === undefined ? accounts.map((a) => a.id) : opts.allowed,
    startAccount: opts.startAccount,
    risk,
    instruments,
    log: new Logger(clock, "error", true).scope("account"),
    busy: () => state.busy,
  });
  return { desk, risk, journal, kv, broker, clock, db, held, state };
}

/** A broker that would send real orders, as far as the desk can tell. */
function liveBroker(): Broker {
  let id: string | null = null;
  const account = (): Result<BrokerAccount> =>
    id === null ? err("No account") : ok({ id, name: `account ${id}`, balance: 50_000, canTrade: true });
  return {
    name: "topstepx",
    mode: "live",
    get accountId() {
      return id;
    },
    selectAccount: async (next: string) => {
      id = next;
      return account();
    },
    connect: async () => account(),
    account: async () => account(),
  } as unknown as Broker;
}

describe("which account", () => {
  it("chooses none for itself when there are several", async () => {
    const w = world();
    await w.desk.start();
    expect(w.desk.ready).toBe(false);
    expect(w.desk.selectedId).toBeNull();
    expect(w.desk.detail).toMatch(/3 accounts may be traded. Choose one on the dashboard/);
  });

  it("starts on the account it was configured with", async () => {
    const w = world({ env: { TOPSTEP_ACCOUNT_ID: "202" } });
    await w.desk.start();
    expect(w.desk.selectedId).toBe("202");
    expect(w.risk.rules.type).toBe("xfa");
  });

  it("goes back to the account last chosen on the dashboard, over the configured one", async () => {
    const db = openDb(":memory:");
    const first = world({ db, env: { TOPSTEP_ACCOUNT_ID: "101" } });
    await first.desk.start();
    await first.desk.select("202");

    const again = world({ db, env: { TOPSTEP_ACCOUNT_ID: "101" } });
    await again.desk.start();
    expect(again.desk.selectedId).toBe("202");
  });

  it("takes the only account there is", async () => {
    const w = world({ accounts: [COMBINE] });
    await w.desk.start();
    expect(w.desk.selectedId).toBe("101");
    expect(w.desk.ready).toBe(true);
  });

  it("does not take the only account when it cannot be traded", async () => {
    const w = world({ accounts: [LIVE] });
    await w.desk.start();
    expect(w.desk.selectedId).toBeNull();
  });

  it("refuses a Live Funded account", async () => {
    const w = world({ accounts: [COMBINE, LIVE] });
    const r = await w.desk.select("505");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/cannot be traded through the API/);
    const view = (await w.desk.list()).accounts.find((a) => a.id === "505");
    expect(view).toMatchObject({ selectable: false, liveFunded: true });
  });

  it("refuses an account that is not on the login", async () => {
    const w = world();
    const r = await w.desk.select("999");
    expect(r.ok).toBe(false);
  });

  it("will not change account while a position is open", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    w.state.busy = true;
    const r = await w.desk.select("202");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Close it before changing account/);
    expect(w.desk.selectedId).toBe("101");
    expect(w.risk.rules.type).toBe("combine");
  });

  it("says which accounts it is not trading", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    expect(w.desk.status().others).toEqual(["EXPRESS-V2-50K-202", "100KTC-V2-33333-003"]);
  });
});

describe("the list of accounts it may trade", () => {
  it("cannot be pointed at an account that is not on the list", async () => {
    const w = world({ allowed: ["101"] });
    const r = await w.desk.select("303");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Not on the list of accounts this engine may trade/);
    expect(w.desk.selectedId).toBeNull();
    expect(w.broker.accountId).not.toBe("303");
  });

  it("takes the one account on the list without being told, however many the login holds", async () => {
    const w = world({ allowed: ["202"] });
    await w.desk.start();
    expect(w.desk.selectedId).toBe("202");
    expect(w.desk.ready).toBe(true);
  });

  it("asks which, when more than one is on the list", async () => {
    const w = world({ allowed: ["101", "202"] });
    await w.desk.start();
    expect(w.desk.selectedId).toBeNull();
    expect(w.desk.detail).toMatch(/2 accounts may be traded. Choose one on the dashboard/);
    expect((await w.desk.select("202")).ok).toBe(true);
    expect((await w.desk.select("101")).ok).toBe(true);
  });

  it("trades nothing when the list is empty", async () => {
    const w = world({ allowed: [] });
    await w.desk.start();
    expect(w.desk.ready).toBe(false);
    expect(w.desk.detail).toMatch(/Set TOPSTEP_ALLOWED_ACCOUNTS in .env/);
    for (const id of ["101", "202", "303"]) {
      expect((await w.desk.select(id)).ok).toBe(false);
    }
  });

  it("trades nothing when none of the accounts listed is on the login", async () => {
    const w = world({ allowed: ["999"] });
    await w.desk.start();
    expect(w.desk.ready).toBe(false);
    expect(w.desk.selectedId).toBeNull();
  });

  it("does not go back to an account that has since been taken off the list", async () => {
    const db = openDb(":memory:");
    const before = world({ db, allowed: ["101", "303"] });
    await before.desk.select("303");
    expect(before.desk.selectedId).toBe("303");

    const after = world({ db, allowed: ["101"] });
    await after.desk.start();
    expect(after.desk.selectedId).toBe("101");
  });

  it("does not start on a configured account that is not on the list", async () => {
    const w = world({ allowed: ["101", "202"], startAccount: "303" });
    await w.desk.start();
    expect(w.desk.selectedId).toBeNull();
  });

  it("shows which accounts are on the list and which are not", async () => {
    const w = world({ allowed: ["101", "202"], startAccount: "101" });
    await w.desk.start();
    const list = (await w.desk.list()).accounts;
    expect(list.map((a) => [a.id, a.allowed, a.selectable, a.selected])).toEqual([
      ["101", true, true, true],
      ["202", true, true, false],
      ["303", false, false, false],
    ]);
    expect(list[2]?.why).toMatch(/Not on the list/);
    expect(w.desk.status()).toMatchObject({ others: ["EXPRESS-V2-50K-202"], listed: true });
  });

  it("will not take settings for an account that is not on the list", async () => {
    const w = world({ allowed: ["101"], startAccount: "101" });
    await w.desk.start();
    const r = await w.desk.saveSettings("303", { type: "xfa" });
    expect(r.ok).toBe(false);
    expect(w.journal.getAccount("paper:303")).toBeNull();
  });

  it("reads the list from .env, and from nowhere else", () => {
    const ids = (env: Record<string, string>) => loadConfig({ FEED: "sim", ...env }).topstep.allowedAccounts;
    expect(ids({})).toEqual([]);
    expect(ids({ TOPSTEP_ALLOWED_ACCOUNTS: "101, 202" })).toEqual(["101", "202"]);
    expect(ids({ TOPSTEP_ALLOWED_ACCOUNTS: "101,101" })).toEqual(["101"]);
    expect(() => ids({ TOPSTEP_ALLOWED_ACCOUNTS: "101; 202" })).toThrow(/is not an account id/);
  });

  it("does not take an account named as the one to start on for one it may trade", async () => {
    // The setting may be left over from another program's use of the login
    expect(loadConfig({ FEED: "sim", TOPSTEP_ACCOUNT_ID: "303" }).topstep.allowedAccounts).toEqual([]);
    const w = world({ allowed: ["101"], env: { TOPSTEP_ACCOUNT_ID: "303" } });
    await w.desk.start();
    expect(w.desk.selectedId).toBe("101");
    expect((await w.desk.select("303")).ok).toBe(false);
  });
});

describe("each account keeps its own books", () => {
  it("takes on the rules of the account selected", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    expect(w.risk.rules).toMatchObject({ type: "combine", size: 50_000, profitTarget: 3000 });
    expect(w.risk.state).toMatchObject({ balance: 50_000, lossFloor: 48_000 });

    await w.desk.select("202");
    expect(w.risk.rules).toMatchObject({ type: "xfa", size: 50_000, profitTarget: null });
    expect(w.risk.state).toMatchObject({ balance: 0, lossFloor: -2000 });

    await w.desk.select("303");
    expect(w.risk.rules).toMatchObject({ type: "combine", size: 100_000, maxLossLimit: 3000 });
    expect(w.risk.state).toMatchObject({ balance: 100_000, lossFloor: 97_000 });
  });

  it("leaves an account as it was, and finds it so on coming back", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    w.risk.recordEntry(NOW);
    w.risk.recordClose(420, NOW);
    (w.broker as PaperBroker).withdraw(-420); // the paper account gained it too
    expect(w.risk.state.balance).toBe(50_420);

    await w.desk.select("202");
    expect(w.risk.state.balance).toBe(0);
    expect(w.risk.state.tradesToday).toBe(0);
    w.risk.recordClose(-150, NOW);
    (w.broker as PaperBroker).withdraw(150);

    await w.desk.select("101");
    expect(w.risk.state).toMatchObject({ balance: 50_420, dayRealized: 420, tradesToday: 1 });
    await w.desk.select("202");
    expect(w.risk.state).toMatchObject({ balance: -150, dayRealized: -150 });
  });

  it("records trades and daily results against the account that made them", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    expect(w.journal.account).toBe("paper:101");
    w.journal.upsertDaily("2026-09-29", { startBalance: 50_000, pnl: 300, trades: 2 });

    await w.desk.select("202");
    expect(w.journal.account).toBe("paper:202");
    w.journal.upsertDaily("2026-09-29", { startBalance: 0, pnl: -80, trades: 1 });

    expect(w.journal.dayResults()).toEqual([{ day: "2026-09-29", pnl: -80, trades: 1 }]);
    expect(w.journal.dayResults("paper:101")).toEqual([{ day: "2026-09-29", pnl: 300, trades: 2 }]);
    expect(w.journal.dayResultsAcross("paper").map((d) => d.pnl).sort()).toEqual([-80, 300]);
  });

  it("rolls into the new trading day when it comes back to an account days later", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    w.risk.recordEntry(NOW);
    w.risk.recordClose(600, NOW);
    (w.broker as PaperBroker).withdraw(-600);
    await w.desk.select("202");

    w.clock.set(NOW + 2 * DAY);
    await w.desk.select("101");
    expect(w.risk.state.tradingDay).toBe(tradingDay(NOW + 2 * DAY));
    expect(w.risk.state).toMatchObject({ balance: 50_600, dayRealized: 0, tradesToday: 0 });
    // The loss limit followed the end-of-day balance up
    expect(w.risk.state.lossFloor).toBe(48_600);
  });

  it("works out where the loss limit is on an account that already has gains", async () => {
    const ahead = describeAccount({ id: "606", name: "50KTC-V2-606", balance: 51_500, canTrade: true });
    const w = world({
      accounts: [ahead, OTHER],
      broker: ({ kv, clock, instruments }) =>
        new PaperBroker(instruments, kv, clock, { startingBalance: 51_500 }),
    });
    // The paper account is given the balance the real one shows
    (w.broker as PaperBroker).selectAccount = async function (this: PaperBroker, id: string) {
      return ok({ id, name: ahead.name, balance: 51_500, canTrade: true });
    } as never;
    await w.desk.select("606");
    expect(w.risk.state.balance).toBe(51_500);
    expect(w.risk.state.lossFloor).toBe(49_500);
  });

  it("pauses trading after a change of account made by hand on a live account", async () => {
    const w = world({ broker: liveBroker });
    await w.desk.select("101");
    expect(w.risk.state.halted).toBe(true);
    expect(w.risk.state.haltReason).toMatch(/Account changed to 50KTC-V2-11111-001. Resume when you are ready/);
  });

  it("does not pause on starting up where it left off", async () => {
    const w = world({ broker: liveBroker, startAccount: "101" });
    await w.desk.start();
    expect(w.desk.ready).toBe(true);
    expect(w.risk.state.halted).toBe(false);
  });
});

describe("what is known about an account", () => {
  it("reads the kind and size from the name", async () => {
    const w = world();
    const list = await w.desk.list();
    expect(list.accounts.map((a) => [a.resolved.type, a.resolved.size, a.resolved.sources.type])).toEqual([
      ["combine", 50_000, "account name"],
      ["xfa", 50_000, "account name"],
      ["combine", 100_000, "account name"],
    ]);
  });

  it("applies what .env says about an account to that account only", async () => {
    const env = {
      TOPSTEP_ACCOUNT_ID: "202",
      TOPSTEP_ACCOUNT_TYPE: "xfa",
      TOPSTEP_ACCOUNT_SIZE: "150000",
      TOPSTEP_PAYOUT_PATH: "consistency",
      RISK_LOSS_FLOOR: "-1200",
    };
    const w = world({ env });
    await w.desk.start();
    expect(w.risk.rules).toMatchObject({ type: "xfa", size: 150_000 });
    expect(w.risk.rules.payout?.path).toBe("consistency");
    expect(w.risk.state.lossFloor).toBe(-1200);

    await w.desk.select("101");
    expect(w.risk.rules).toMatchObject({ type: "combine", size: 50_000 });
    expect(w.risk.state.lossFloor).toBe(48_000);
  });

  it("assumes the tightest rules for an account whose name says nothing", async () => {
    const odd = describeAccount({ id: "707", name: "MYSTERY", balance: 50_000, canTrade: true });
    const w = world({ accounts: [odd, OTHER] });
    const view = (await w.desk.list()).accounts[0];
    expect(view?.resolved).toMatchObject({ type: "combine", size: 50_000 });
    expect(view?.resolved.sources).toMatchObject({ type: "assumed", size: "assumed" });
  });

  it("lets the dashboard correct it, which wins over everything else", async () => {
    const w = world({ startAccount: "202" });
    await w.desk.start();
    expect(w.risk.rules.payout?.path).toBe("standard");
    expect(w.risk.rules.consistencyPct).toBeNull();

    const r = await w.desk.saveSettings("202", { payoutPath: "consistency", payoutCapDoubled: true });
    expect(r.ok).toBe(true);
    expect(w.risk.rules.payout).toMatchObject({ path: "consistency", cap: 6000 });
    expect(w.risk.rules.consistencyPct).toBe(0.4);
    if (r.ok) expect(r.value.resolved.sources.payoutPath).toBe("dashboard");
  });

  it("keeps a correction across a restart", async () => {
    const db = openDb(":memory:");
    const w = world({ db, startAccount: "202" });
    await w.desk.start();
    await w.desk.saveSettings("202", { payoutPath: "consistency", lossFloor: -900 });

    const again = world({ db });
    await again.desk.start();
    expect(again.risk.rules.payout?.path).toBe("consistency");
    expect(again.risk.state.lossFloor).toBe(-900);
  });

  it("takes the loss limit level it is given", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    await w.desk.saveSettings("101", { lossFloor: 49_250 });
    expect(w.risk.state.lossFloor).toBe(49_250);
    expect(w.risk.cushion).toBe(750);
  });

  it("will not change what kind of account this is while a position is open", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    w.state.busy = true;
    const r = await w.desk.saveSettings("101", { type: "xfa" });
    expect(r.ok).toBe(false);
    expect(w.risk.rules.type).toBe("combine");
  });

  it("can describe an account that is not in use without disturbing the one that is", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    const r = await w.desk.saveSettings("202", { payoutPath: "consistency" });
    expect(r.ok && r.value.resolved.payoutPath).toBe("consistency");
    expect(w.risk.rules.type).toBe("combine");
    expect(w.desk.selectedId).toBe("101");
  });
});

describe("payouts", () => {
  const funded = async (balance: number) => {
    const w = world({ startAccount: "202" });
    await w.desk.start();
    (w.broker as PaperBroker).withdraw(-balance);
    w.risk.state.balance = balance;
    w.risk.state.dayStartBalance = balance;
    w.risk.state.lossFloor = Math.min(balance - 2000, 0);
    return w;
  };

  it("records one, takes the money out, and moves the loss limit to $0", async () => {
    const w = await funded(1800);
    expect(w.risk.state.lossFloor).toBe(-200);
    const r = await w.desk.recordPayout(600);
    expect(r.ok).toBe(true);
    expect(w.risk.state).toMatchObject({ balance: 1200, lossFloor: 0, payouts: 1 });
    expect(w.journal.payouts()).toMatchObject([
      { amount: 600, balanceBefore: 1800, balanceAfter: 1200, source: "recorded", day: "2026-09-29" },
    ]);
    const paper = await w.broker.account();
    expect(paper.ok && paper.value.balance).toBe(1200);
  });

  it("refuses less than Topstep's minimum, more than the balance, and nonsense", async () => {
    const w = await funded(1800);
    expect((await w.desk.recordPayout(100)).ok).toBe(false);
    expect((await w.desk.recordPayout(5000)).ok).toBe(false);
    expect((await w.desk.recordPayout(Number.NaN)).ok).toBe(false);
    expect(w.risk.state.balance).toBe(1800);
    expect(w.journal.payouts()).toEqual([]);
  });

  it("refuses on an account that is not funded", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    const r = await w.desk.recordPayout(500);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Express Funded Account/);
  });

  it("refuses while a position is open", async () => {
    const w = await funded(1800);
    w.state.busy = true;
    expect((await w.desk.recordPayout(600)).ok).toBe(false);
  });

  it("recognizes money that left a funded account while nothing was open", async () => {
    const w = await funded(3000);
    const found = w.desk.sync(2000, true);
    expect(found).toMatchObject({ amount: 1000, source: "detected", balanceAfter: 2000 });
    expect(w.risk.state).toMatchObject({ balance: 2000, lossFloor: 0, dayRealized: 0 });
  });

  it("treats a smaller drop, or one with a position open, as a change in the balance", async () => {
    const w = await funded(3000);
    expect(w.desk.sync(2900, true)).toBeNull();
    expect(w.risk.state).toMatchObject({ balance: 2900, dayRealized: -100, payouts: 0 });
    expect(w.desk.sync(2500, false)).toBeNull();
    expect(w.risk.state).toMatchObject({ balance: 2500, dayRealized: -500, payouts: 0 });
  });

  it("never takes a drop in a Combine for a payout", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    expect(w.desk.sync(49_000, true)).toBeNull();
    expect(w.risk.state).toMatchObject({ balance: 49_000, dayRealized: -1000 });
  });

  it("on a live account, records only what shows at the broker", async () => {
    const w = world({ broker: liveBroker, accounts: [FUNDED, OTHER] });
    await w.desk.select("202");
    // The stub broker reports 50,000 whatever happens, so nothing has left
    w.risk.state.balance = 50_000;
    const r = await w.desk.recordPayout(1000);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Request the payout in the Topstep dashboard first/);
    expect(w.journal.payouts()).toEqual([]);
  });

  it("shows in the program, and starts the count toward the next one again", async () => {
    const w = await funded(3000);
    for (let i = 5; i >= 1; i--) {
      w.journal.upsertDaily(tradingDay(NOW - i * DAY - 4 * DAY), { startBalance: 0, pnl: 400, trades: 2 });
    }
    expect(w.desk.program()?.payout).toMatchObject({ winningDays: 5, eligible: true });
    await w.desk.recordPayout(1000);
    const after = w.desk.program()?.payout;
    expect(after).toMatchObject({ winningDays: 0, eligible: false, totalPaid: 1000, floorLocked: true });
    expect(w.desk.program()?.stages.map((s) => s.state)).toEqual(["done", "done", "current", "manual"]);
  });
});

describe("checking the other accounts, when asked to", () => {
  const started = async (opts: Parameters<typeof world>[0] = {}) => {
    const w = world({
      startAccount: "101",
      ...opts,
      env: { CROSS_ACCOUNT_GUARD: "true", ...opts.env },
    });
    await w.desk.start();
    return w;
  };

  it("is off unless asked for, and then looks at no other account", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    w.held.push({ accountName: OTHER.name, root: "MNQ", side: "short", size: 3 });
    w.state.directoryDown = true;
    expect(await w.desk.hedgeCheck("MNQ", "long")).toBeUndefined();
    expect(await w.desk.hedged([{ symbol: "MNQ", side: "long" }])).toEqual([]);
    expect(w.desk.status().guard).toMatchObject({ enabled: false, checkedAt: null, error: null });
  });

  const other = (root: string, side: "long" | "short", size = 2): HeldElsewhere => ({
    accountName: OTHER.name,
    root,
    side,
    size,
  });

  it("allows a trade when the other accounts hold nothing", async () => {
    const w = await started();
    expect(await w.desk.hedgeCheck("MNQ", "long")).toMatchObject({ ok: true });
  });

  it("allows a trade on the same side as another account", async () => {
    const w = await started();
    w.held.push(other("MNQ", "long"));
    expect(await w.desk.hedgeCheck("MNQ", "long")).toMatchObject({ ok: true });
  });

  it("refuses a trade opposite a position in another account, and says which", async () => {
    const w = await started();
    w.held.push(other("MNQ", "short", 3));
    const r = await w.desk.hedgeCheck("MNQ", "long");
    expect(r?.ok).toBe(false);
    expect(r?.detail).toMatch(/100KTC-V2-33333-003 is short 3 MNQ. Going long MNQ here would be hedging across accounts/);
  });

  it("counts a related market by default", async () => {
    const w = await started();
    w.held.push(other("ES", "short"));
    expect((await w.desk.hedgeCheck("MNQ", "long"))?.ok).toBe(false);
    expect((await w.desk.hedgeCheck("MGC", "long"))?.ok).toBe(true);
  });

  it("counts only the same market when told to", async () => {
    const related = await started({ env: { CROSS_ACCOUNT_SCOPE: "underlying" } });
    related.held.push(other("ES", "short"));
    expect((await related.desk.hedgeCheck("MNQ", "long"))?.ok).toBe(true);

    const same = await started({ env: { CROSS_ACCOUNT_SCOPE: "underlying" } });
    same.held.push(other("NQ", "short"));
    expect((await same.desk.hedgeCheck("MNQ", "long"))?.ok).toBe(false);
  });

  it("refuses to trade blind when the other accounts cannot be read", async () => {
    const w = await started();
    w.state.directoryDown = true;
    const r = await w.desk.hedgeCheck("MNQ", "long");
    expect(r?.ok).toBe(false);
    expect(r?.detail).toMatch(/could not be read .* an opposite position cannot be ruled out/);
    expect(w.desk.status().guard.error).toMatch(/timeout/);
  });

  it("has nothing to check when there is no other account, or only a practice one", async () => {
    expect(await (await started({ accounts: [COMBINE] })).desk.hedgeCheck("MNQ", "long")).toBeUndefined();
    expect(
      await (await started({ accounts: [COMBINE, PRACTICE] })).desk.hedgeCheck("MNQ", "long")
    ).toBeUndefined();
  });

  it("finds a position of its own that another account has since moved opposite to", async () => {
    const w = await started({ env: { CROSS_ACCOUNT_POLL_SEC: "0" } });
    const mine = [
      { symbol: "NQ", root: "MNQ", side: "long" as const },
      { symbol: "GC", root: "MGC", side: "short" as const },
    ];
    expect(await w.desk.hedged(mine)).toEqual([]);
    w.held.push(other("MNQ", "short"));
    const clashes = await w.desk.hedged(mine);
    expect(clashes.map((c) => c.symbol)).toEqual(["NQ"]);
    expect(clashes[0]?.reason).toMatch(/100KTC-V2-33333-003 went short MNQ while this account is long MNQ/);
  });

  it("looks at the other accounts only when it holds something", async () => {
    const w = await started({ env: { CROSS_ACCOUNT_POLL_SEC: "0" } });
    w.held.push(other("MNQ", "short"));
    expect(await w.desk.hedged([])).toEqual([]);
    expect(w.desk.status().guard.checkedAt).toBeNull();
  });
});

describe("choices measured on the account's results", () => {
  const withDays = async (n: number, pnl: (i: number) => number, account = "101") => {
    const w = world({ startAccount: account });
    await w.desk.start();
    for (let i = 0; i < n; i++) {
      w.journal.upsertDaily(tradingDay(NOW - (n - i + 1) * DAY), {
        startBalance: 0,
        pnl: pnl(i),
        trades: 2,
      });
    }
    return w;
  };

  it("assumes a reserve the size of the loss limit until there is a record", async () => {
    const w = await withDays(4, () => 200);
    const p = w.desk.program();
    expect(p?.advice).toMatchObject({ reserveInUse: 2000, reserveSource: "assumed" });
    expect(p?.advice.reserve.ready).toBe(false);
    expect(p?.advice.path?.ready).toBe(false);
  });

  it("uses the reserve the results favor once there is one", async () => {
    const w = await withDays(30, (i) => (i % 20 < 12 ? 260 : -180));
    const p = w.desk.program();
    expect(p?.advice.reserveSource).toBe("measured");
    expect(p?.advice.reserve.best).toBe(p?.advice.reserveInUse as number);
    expect(p?.advice.reserve.outcomes).toHaveLength(6);
    expect(p?.advice.path?.ready).toBe(true);
  });

  it("uses the reserve in .env when there is one, whatever the results say", async () => {
    const w = world({ startAccount: "101", env: { PAYOUT_RESERVE_USD: "1200" } });
    await w.desk.start();
    expect(w.desk.reserve).toBe(1200);
    expect(w.desk.program()?.advice.reserveSource).toBe("configuration");
  });

  it("judges a new account on the results of the ones before it", async () => {
    const w = await withDays(30, (i) => (i % 20 < 12 ? 260 : -180), "101");
    await w.desk.select("202");
    expect(w.journal.dayResults()).toEqual([]);
    const p = w.desk.program();
    expect(p?.advice.borrowed).toBe(true);
    expect(p?.advice.reserve.sample).toBe(30);
    // The path can no longer be chosen
    expect(p?.advice.path).toBeNull();
  });
});

describe("exchange price limits", () => {
  const minute = (t: number, c: number, h = c, l = c): Bar => ({ t, o: c, h, l, c, v: 1 });

  it("measures from the prior settlement in stored prices", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    // Monday 15:00 CT settlement at 20,000, in the five-minute bars that history is kept in
    w.journal.upsertBars("NQ", "5m", [minute(Date.parse("2026-09-28T19:55:00Z"), 20_000)]);
    const mnq = getInstrument("NQ");
    expect(w.desk.priceLimit(mnq, 20_400)).toMatchObject({ ok: true });
    const far = w.desk.priceLimit(mnq, 21_000);
    expect(far?.ok).toBe(false);
    expect(far?.detail).toMatch(/5.0% from the prior settlement/);
  });

  it("measures Bitcoin on the range of the last hour", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    // The feed has recorded no one-minute bars yet, so the five-minute ones serve
    w.journal.upsertBars("BTC", "5m", [
      minute(NOW - 40 * 60_000, 96_000, 96_400, 95_800),
      minute(NOW - 10 * 60_000, 90_000, 90_500, 88_500),
    ]);
    const r = w.desk.priceLimit(getInstrument("BTC"), 89_000);
    expect(r?.ok).toBe(false);
    expect(r?.detail).toMatch(/range in the last hour, within 2% of the 10.0% circuit breaker/);
  });

  it("prefers the last hour's one-minute bars once there are enough of them", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    w.journal.upsertBars("BTC", "5m", [minute(NOW - 30 * 60_000, 90_000, 99_000, 81_000)]);
    // Forty quiet minutes of one-minute bars say the last hour was calm
    w.journal.upsertBars(
      "BTC",
      "1m",
      Array.from({ length: 40 }, (_, i) => minute(NOW - (40 - i) * 60_000, 90_000, 90_100, 89_900))
    );
    expect(w.desk.priceLimit(getInstrument("BTC"), 90_000)?.ok).toBe(true);
  });

  it("has nothing to say without a price", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    expect(w.desk.priceLimit(getInstrument("NQ"), null)).toBeUndefined();
  });
});

describe("what an account's name says", () => {
  const BOUGHT_WITH = describeAccount({
    id: "808",
    name: "50KTC-SKU-V2-DLL-1234-12345678",
    balance: 50_000,
    canTrade: true,
  });

  it("reads a Trading Combine bought with a Daily Loss Limit", async () => {
    expect(BOUGHT_WITH).toMatchObject({ type: "combine", size: 50_000, dailyLossLimit: true, liveFunded: false });
    const w = world({ accounts: [BOUGHT_WITH, COMBINE] });
    await w.desk.select("808");
    expect(w.risk.rules).toMatchObject({ type: "combine", size: 50_000, dailyLossLimit: 1000 });
    // The engine's own budget for a day stays inside Topstep's
    expect(w.risk.dailyLossBudget).toBeLessThan(1000);
  });

  it("assumes no Daily Loss Limit where the name does not say", async () => {
    expect(COMBINE.dailyLossLimit).toBeUndefined();
    const w = world({ startAccount: "101" });
    await w.desk.start();
    expect(w.risk.rules.dailyLossLimit).toBeNull();
  });

  it("can be corrected on the dashboard", async () => {
    const w = world({ accounts: [BOUGHT_WITH, COMBINE] });
    await w.desk.select("808");
    await w.desk.saveSettings("808", { dailyLossLimit: false });
    expect(w.risk.rules.dailyLossLimit).toBeNull();
  });

  it("does not mistake other letters for it", () => {
    const named = (name: string) => describeAccount({ id: "1", name, balance: 0, canTrade: true });
    expect(named("50KTC-V2-DOLLAR-1").dailyLossLimit).toBeUndefined();
    expect(named("50KTC-V2-12345-678").dailyLossLimit).toBeUndefined();
  });
});

describe("would another account earn more", () => {
  const seed = (
    w: World,
    rows: { check: string | null; r: number; gate?: boolean; action?: string; take?: boolean }[]
  ) => {
    const now = w.clock.now();
    for (const [i, row] of rows.entries()) {
      const id = w.journal.insertCandidate(
        {
          t: now - (i + 1) * 3_600_000,
          symbol: "NQ",
          strategyId: "s",
          strategyName: "S",
          side: "long",
          entry: 100,
          stop: 99,
          target: 102,
          riskTicks: 4,
          targetR: 2,
          regime: "ranging",
          session: "rth_open",
          features: {},
          plan: {},
        },
        { stage: "risk", action: (row.action ?? "skipped") as "skipped", reason: "x" }
      );
      w.journal.updateCandidate(id, {
        gatePass: row.gate ?? true,
        riskCheck: row.check,
        outcome: row.r > 0 ? "win" : "loss",
        outcomeR: row.r,
        outcomeT: now,
      });
      if (row.take !== false) {
        w.journal.db
          .query(
            `INSERT INTO model_decisions (t, role, model, case_kind, case_id, seq, decision, confidence, detail, baseline_r, cost, latency_ms, acted, outcome_r, value_r, graded_at)
             VALUES (?, 'entry', 'm', 'live', ?, 0, 'take', 0.6, '', NULL, 0.01, 1000, 0, ?, ?, ?)`
          )
          .run(now, id, row.r, row.r, now);
      }
    }
  };
  const withChampion = async () => {
    const w = world({ startAccount: "101" });
    (w.desk as unknown as { deps: { champion: () => string } }).deps.champion = () => "m";
    await w.desk.start();
    return w;
  };

  it("says it does not know until enough has been turned away", async () => {
    const w = await withChampion();
    seed(w, Array.from({ length: 10 }, () => ({ check: "size", r: 2 })));
    const g = w.desk.growth();
    expect(g.verdict).toBe("not yet");
    expect(g.n).toBe(10);
    expect(g.note).toMatch(/too few to say/);
  });

  it("says yes when what was turned away would clearly have paid", async () => {
    const w = await withChampion();
    seed(w, Array.from({ length: 40 }, (_, i) => ({ check: i % 2 ? "size" : "trade_count", r: i % 3 ? 2 : -1 })));
    const g = w.desk.growth();
    expect(g.verdict).toBe("would earn more");
    expect(g.tStat).toBeGreaterThan(2);
    expect(g.turnedAway.map((t) => t.check).sort()).toEqual(["size", "trade_count"]);
    expect(g.note).toMatch(/Another account could have taken them/);
  });

  it("says no when what was turned away would not have paid", async () => {
    const w = await withChampion();
    seed(w, Array.from({ length: 40 }, (_, i) => ({ check: "position_count", r: i % 2 ? 1 : -1.05 })));
    const g = w.desk.growth();
    expect(g.verdict).toBe("no");
    expect(g.note).toMatch(/would not have earned more/);
  });

  it("counts only what the classifier passed, the model would have taken, and the account refused", async () => {
    const w = await withChampion();
    seed(w, [
      { check: "size", r: 2 },
      { check: "size", r: 2, gate: false }, // the classifier did not pass it
      { check: "size", r: 2, take: false }, // the model would have skipped it
      { check: "news", r: 2 }, // refused for safety, not for room
      { check: "size", r: 2, action: "traded" }, // it was taken
    ]);
    expect(w.desk.growth().n).toBe(1);
  });

  it("counts everything the classifier passed when no model has been chosen", async () => {
    const w = world({ startAccount: "101" });
    await w.desk.start();
    seed(w, [{ check: "size", r: 2, take: false }, { check: "size", r: 1 }]);
    expect(w.desk.growth().n).toBe(2);
    expect(w.desk.growth().judgedBy).toBeNull();
  });

  it("says yes when the payout cap, not the balance, limits what can be taken", async () => {
    const w = world({ startAccount: "202" });
    await w.desk.start();
    w.risk.state.balance = 6000; // half is 3,000; the cap is 2,000
    const g = w.desk.growth();
    expect(g.payoutCapBinding).toBe(true);
    expect(g.verdict).toBe("would earn more");
    expect(g.note).toMatch(/a second one would double it/);
  });
});
