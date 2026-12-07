/**
 * Runtime: builds a running system from configuration.
 */

import { join } from "node:path";
import { OpenRouterClient } from "../clients/openrouter";
import { ProjectXClient } from "../clients/projectx";
import { SimClock, SystemClock, type Clock } from "../core/clock";
import type { AccountType, AppConfig } from "../core/config";
import { getInstrument, wholeOf } from "../core/instruments";
import { Logger } from "../core/logger";
import { ctParts } from "../core/time";
import type { Bar, InstrumentSpec, Result } from "../core/types";
import {
  describeAccount,
  FixedDirectory,
  TopstepDirectory,
  type AccountDirectory,
  type AccountOption,
} from "../execution/accounts";
import type { Broker } from "../execution/broker";
import { PaperBroker } from "../execution/paperBroker";
import { ProjectXBroker } from "../execution/projectxBroker";
import { resolveContracts } from "../market/contracts";
import { ProjectXFeed, ReplayFeed, type MarketFeed } from "../market/feed";
import { generateBars } from "../market/synthetic";
import { detectAccount, rulesFor, type AccountRules } from "../topstep/rules";
import { startServer, type DashboardServer } from "../server/api";
import { KvStore, openDb, type Db } from "../storage/db";
import { Journal, type TradeRow } from "../storage/journal";
import { detectHost } from "./compliance";
import { Engine } from "./engine";
import { ASK_PURPOSE } from "../intelligence/ask";
import { stubFetch } from "./stubAi";

export interface Runtime {
  config: AppConfig;
  engine: Engine;
  server: DashboardServer | null;
  feed: MarketFeed;
  db: Db;
  logger: Logger;
  rules: AccountRules;
  rulesSource: string;
  stop(): Promise<void>;
}

/** ProjectX login error codes, as published in the Gateway API reference. */
export const LOGIN_ERRORS: Record<number, string> = {
  1: "user not found",
  2: "password verification failed",
  3: "invalid credentials: the API key is wrong or has been replaced",
  4: "app not found",
  5: "app verification failed",
  6: "invalid device",
  7: "agreements not signed: accept them in TopstepX first",
  8: "unknown error",
  9: "no API subscription: the TopstepX API add-on is not active",
  10: "API key authentication is disabled for this user",
};

export function explainLogin(code: number | undefined, fallback?: string): string {
  if (code === undefined) return fallback ?? "login failed";
  return `${LOGIN_ERRORS[code] ?? "login failed"} (code ${code})`;
}

export function dbPath(config: AppConfig): string {
  // Simulated runs get their own database so they can never be mistaken for,
  // or mixed into, real results.
  return join(config.dataDir, config.feed === "sim" ? "simulation.db" : "market-ai.db");
}

export function buildInstruments(config: AppConfig): Map<string, InstrumentSpec> {
  return new Map(config.symbols.map((s) => [s, getInstrument(s)]));
}

/**
 * The full-size contract of each market that trades in two sizes, by
 * market: a whole contract costs a third of the fees of the ten micros it
 * stands for, so a trade goes in it when the budget buys one.
 */
export function buildVehicles(instruments: Map<string, InstrumentSpec>): Map<string, InstrumentSpec> {
  const out = new Map<string, InstrumentSpec>();
  for (const spec of instruments.values()) {
    const whole = wholeOf(spec.symbol);
    if (whole && whole.root !== spec.root) out.set(spec.symbol, whole);
  }
  return out;
}

/** Every contract size an order may go in, by exchange root: "MNQ" and "NQ" for the Nasdaq. */
export function tradableInstruments(
  instruments: Map<string, InstrumentSpec>,
  vehicles: Map<string, InstrumentSpec>
): Map<string, InstrumentSpec> {
  return new Map([...instruments.values(), ...vehicles.values()].map((v) => [v.root, v] as const));
}

export function chooseRules(
  config: AppConfig,
  accountName?: string
): { rules: AccountRules; source: string } {
  const detected = accountName ? detectAccount(accountName) : null;
  const type: AccountType | undefined = config.topstep.accountType ?? detected?.type;
  const size = config.topstep.accountSize ?? detected?.size;
  const opts = { dailyLossLimitEnabled: config.risk.dailyLossLimitEnabled };

  if (type && size) {
    const fromConfig = config.topstep.accountType && config.topstep.accountSize;
    return {
      rules: rulesFor(type, size, opts),
      source: fromConfig ? "configuration" : `account name "${accountName}"`,
    };
  }
  // Unknown account: assume the tightest limits rather than the loosest.
  return {
    rules: rulesFor(type ?? "combine", size ?? 50_000, opts),
    source:
      "default (could not tell the account type and size; set TOPSTEP_ACCOUNT_TYPE and TOPSTEP_ACCOUNT_SIZE)",
  };
}

const SIM_PRICES: Record<string, number> = {
  NQ: 21500, ES: 6100, YM: 44000, RTY: 2300, GC: 2650, CL: 72, BTC: 96000,
};

/** How far a synthetic one-minute bar moves, as a fraction of price. */
const SIM_VOLATILITY: Partial<Record<InstrumentSpec["group"], number>> = {
  energy: 0.0005,
  crypto: 0.0007,
};

/**
 * Accounts for a simulated run: a Combine, the Express Funded Account that
 * follows it, and one that another program is trading, so that choosing
 * between accounts and keeping clear of the third can be seen working.
 */
function simulatedAccounts(clock: Clock): FixedDirectory {
  const account = (id: string, name: string, balance: number): AccountOption =>
    describeAccount({ id, name, balance, canTrade: true });
  const other = "50KTC-SIM-OTHER";
  return new FixedDirectory(
    [
      account("sim-combine", "50KTC-SIM-0001", 50_000),
      account("sim-xfa", "EXPRESS-50K-SIM-0002", 0),
      account("sim-other", other, 50_000),
    ],
    (selectedId) => {
      if (selectedId === "sim-other") return [];
      // The other program is long the Nasdaq through the US morning.
      const m = ctParts(clock.now()).minuteOfDay;
      return m >= 9 * 60 && m < 11 * 60
        ? [{ accountName: other, root: "MNQ", side: "long", size: 2 }]
        : [];
    }
  );
}

function syntheticData(
  instruments: Map<string, InstrumentSpec>,
  from: number,
  to: number
): Map<string, Bar[]> {
  const out = new Map<string, Bar[]>();
  let seed = 41;
  for (const spec of instruments.values()) {
    out.set(
      spec.symbol,
      generateBars({
        symbol: spec.symbol,
        tf: "1m",
        from,
        to,
        startPrice: SIM_PRICES[spec.symbol] ?? 1000,
        tickSize: spec.tickSize,
        barVol: SIM_VOLATILITY[spec.group] ?? 0.00028,
        seed: seed++,
      })
    );
  }
  return out;
}

export interface BuildOptions {
  withServer?: boolean;
  /** Called when the engine needs to be restarted, as after a contract roll */
  onRestartRequest?: (why: string) => void;
  logLevel?: "debug" | "info" | "warn" | "error";
  /** Simulated runs: days of history before the replay, and days replayed */
  simHistoryDays?: number;
  simReplayDays?: number;
  simDelayMs?: number;
}

export async function buildRuntime(
  config: AppConfig,
  options: BuildOptions = {}
): Promise<Runtime> {
  const simulated = config.feed === "sim";
  const db = openDb(dbPath(config));
  const instruments = buildInstruments(config);
  const vehicles = buildVehicles(instruments);

  let clock: Clock;
  let feed: MarketFeed;
  let broker: Broker;
  let directory: AccountDirectory;
  let allowedAccounts = config.topstep.allowedAccounts;
  let checkContracts: (() => Promise<string[]>) | undefined;
  let adoptTrade: ((t: TradeRow) => Result<void>) | undefined;
  let bookBroker: ((accountId: string) => { broker: Broker; adopt?: (t: TradeRow) => Result<void> }) | undefined;

  const bootLog = new Logger(new SystemClock(), options.logLevel ?? "info");

  if (simulated) {
    const day = 86_400_000;
    const replayDays = options.simReplayDays ?? 5;
    const historyDays = options.simHistoryDays ?? 45;
    // End the replay on a fixed past Friday so every run covers full sessions.
    const to = Date.parse("2026-09-26T05:00:00Z");
    const startAt = to - replayDays * day;
    const from = startAt - historyDays * day;

    const sim = new SimClock(startAt);
    clock = sim;
    directory = simulatedAccounts(sim);
    // The simulated login holds three accounts, of which the engine is
    // given two. The third stands for one that belongs to something else.
    if (config.topstep.allowedAccounts.length === 0) {
      allowedAccounts = ["sim-combine", "sim-xfa"];
    }
    feed = new ReplayFeed(syntheticData(instruments, from, to), sim, {
      startAt,
      delayMs: options.simDelayMs ?? 5,
      label: "Replaying synthetic prices",
    });
  } else {
    clock = new SystemClock();
    // The client is given no account of its own. Every request names the
    // account it is for, so none can land on another by default.
    const client = new ProjectXClient({
      userName: config.topstep.userName,
      apiKey: config.topstep.apiKey,
      timeout: 30_000,
    });
    const accounts = new TopstepDirectory(client);
    directory = accounts;

    const log = bootLog.scope("startup");
    const auth = await client.authenticate();
    if (!auth.success) {
      log.error(`Topstep login failed: ${explainLogin(auth.errorCode, auth.error)}`);
    } else {
      const resolved = await resolveContracts(client, instruments);
      if (!resolved.ok) log.error(resolved.error);
      else {
        // A trade goes in the full-size contract only where the gateway has it.
        const learned = new Map(resolved.value);
        for (const [symbol, whole] of [...vehicles]) {
          const small = instruments.get(symbol);
          const id = small?.dataContractId;
          if (id && id !== small?.contractId) {
            whole.contractId = id;
            whole.dataContractId = id;
            learned.set(id, whole.root);
          } else {
            vehicles.delete(symbol);
          }
        }
        accounts.learn(learned);
      }
    }

    // The contract traded changes about once a month. Resolving again into a
    // copy of the specs says whether it has, without disturbing the ones in use.
    checkContracts = async () => {
      const fresh = new Map(
        [...instruments].map(([k, v]) => [k, { ...v, contractId: undefined, dataContractId: undefined }])
      );
      const res = await resolveContracts(client, fresh);
      if (!res.ok) return [];
      return [...instruments.values()]
        .filter((spec) => {
          const f = fresh.get(spec.symbol);
          return f?.contractId !== spec.contractId || f?.dataContractId !== spec.dataContractId;
        })
        .map((spec) => spec.symbol);
    };

    const session = {
      hardCloseMin: config.risk.hardCloseMin,
      holidays: new Set(config.risk.holidays),
    };
    feed = new ProjectXFeed(client, instruments, clock, session, bootLog.scope("feed"));

    if (config.mode === "live") {
      const live = new ProjectXBroker(client, tradableInstruments(instruments, vehicles), clock, bootLog.scope("broker"), {
        accountId: config.topstep.accountId,
        allowedAccounts: config.topstep.allowedAccounts,
        bracketMode: config.topstep.bracketMode,
      });
      broker = live;
      // A real-money account traded beside a Practice account has a broker
      // of its own, held to the same allowed list. See book.ts.
      bookBroker = (accountId) => {
        const b = new ProjectXBroker(client, tradableInstruments(instruments, vehicles), clock, bootLog.scope("broker"), {
          allowedAccounts: config.topstep.allowedAccounts,
          bracketMode: config.topstep.bracketMode,
        });
        return {
          broker: b,
          adopt: (t) =>
            b.adopt({
              symbol: t.vehicle ?? instruments.get(t.symbol)?.root ?? t.symbol,
              side: t.side,
              qty: t.qty,
              entry: t.entryPrice,
              entryT: t.entryT,
              stop: t.stopPrice,
              target: t.targetPrice,
              tag: String(t.brokerRefs.tag ?? `mai-${t.id}`),
            }),
        };
      };
      adoptTrade = (t) =>
        live.adopt({
          // The broker holds the contract, named by its root.
          symbol: t.vehicle ?? instruments.get(t.symbol)?.root ?? t.symbol,
          side: t.side,
          qty: t.qty,
          entry: t.entryPrice,
          entryT: t.entryT,
          stop: t.stopPrice,
          target: t.targetPrice,
          tag: String(t.brokerRefs.tag ?? `mai-${t.id}`),
        });
    }
  }

  const logger = new Logger(clock, options.logLevel ?? "info");
  logger.attachDb(db);

  // Where the engine starts from. The account selected brings its own rules.
  const { rules, source } = chooseRules(config);

  if (config.mode === "paper" || simulated) {
    broker = new PaperBroker(tradableInstruments(instruments, vehicles), new KvStore(db, () => clock.now()), clock, {
      startingBalance: rules.startingBalance,
      accountName: simulated ? "Simulated account" : "Paper account",
    });
  }

  if (config.mode === "live") {
    const host = detectHost();
    if (host.looksLikeServer) {
      throw new Error(
        `Refusing to trade live: ${host.detail}. Topstep requires orders to originate from your personal device.`
      );
    }
  }

  const journal = new Journal(db, clock);
  const ai = new OpenRouterClient({
    apiKey: config.ai.stub ? "simulated" : config.ai.apiKey,
    baseUrl: config.ai.baseUrl,
    clock,
    // Questions asked on the console, and the classifier, have budgets of their own.
    ledger: journal.ledger({ except: ASK_PURPOSE, exceptKind: "jev" }),
    dailyBudgetUsd: config.ai.dailyBudgetUsd,
    monthlyBudgetUsd: config.ai.monthlyBudgetUsd,
    fetchImpl: config.ai.stub ? stubFetch : undefined,
  });
  // The classifier keeps scoring every opportunity when the models' budget
  // is spent: it costs a hundredth of a cent a call and learns from each.
  const classifier = new OpenRouterClient({
    apiKey: config.ai.stub ? "simulated" : config.ai.apiKey,
    baseUrl: config.ai.baseUrl,
    clock,
    ledger: journal.ledger({ kind: "jev" }),
    dailyBudgetUsd: config.ai.jevDailyBudgetUsd,
    monthlyBudgetUsd: config.ai.jevMonthlyBudgetUsd,
    fetchImpl: config.ai.stub ? stubFetch : undefined,
  });

  const engine = new Engine({
    config,
    clock,
    db,
    feed,
    broker: broker!,
    ai,
    classifier,
    logger,
    instruments,
    vehicles,
    rules,
    directory,
    allowedAccounts,
    startAccount: simulated ? "sim-combine" : undefined,
    checkContracts,
    requestRestart: options.onRestartRequest,
    adoptTrade,
    bookBroker,
    openDb: bookBroker ? () => openDb(dbPath(config)) : undefined,
    awaitJobs: simulated,
  });

  if (simulated) {
    // A simulation must not reach the network or borrow real headlines.
    engine.news.refreshCalendar = async () => 0;
    engine.news.refreshHeadlines = async () => 0;
  }

  const server =
    options.withServer === false ? null : startServer(engine, config, logger.scope("server"));

  return {
    config,
    engine,
    server,
    feed,
    db,
    logger,
    rules,
    rulesSource: source,
    async stop() {
      await engine.stop();
      server?.stop();
      db.close();
    },
  };
}
