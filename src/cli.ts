#!/usr/bin/env bun
/**
 * Tick Vision command line.
 *
 *   bun run start      run the engine and dashboard
 *   bun run demo       run on synthetic prices with placeholder AI
 *   bun run doctor     check credentials, connectivity and compliance
 *   bun run backtest   backtest the strategies over stored history
 *   bun run report     write an audit report of trades and their reasons
 *   bun run models     show how each model has measured up
 *   bun run ai-backtest  grade the classifier and the models on price history
 *   bun run order-test   one controlled round trip through the live broker code
 *   bun run import-history  years of price history from Databento, bought once
 *   bun run projection --strategy ID   a strategy's record over the whole history
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { computeSnapshots, runBacktest } from "./backtest/engine";
import { ProjectXClient } from "./clients/projectx";
import { loadConfig, redactConfig, type AppConfig } from "./core/config";
import { HYPOTHETICAL_NOTICE } from "./core/hypothetical";
import { readEnvFile, setEnvValues, withFileCredentials } from "./core/envFile";
import { contractSpec, getInstrument, INSTRUMENTS, MARKETS } from "./core/instruments";
import { resample } from "./market/bars";
import { keyFromExchangeSymbol } from "./market/continuous";
import { CLEAN_FROM, Databento, monthChunks, nameBars } from "./market/databento";
import { recordHistory } from "./market/history";
import { marketWindows } from "./learning/lab";
import { projectStrategy } from "./learning/projection";
import { errorMessage, Logger } from "./core/logger";
import { ctDateString, ctTimeString } from "./core/time";
import { err, ok, type InstrumentSpec, type Result } from "./core/types";
import { SystemClock } from "./core/clock";
import { createArena, ideationModels } from "./engine/arenaSetup";
import { detectHost, detectVpn } from "./engine/compliance";
import {
  buildInstruments,
  buildRuntime,
  chooseRules,
  dbPath,
  explainLogin,
} from "./engine/runtime";
import { CALENDAR_URL, DEFAULT_FEEDS } from "./intelligence/news";
import { resolveContracts } from "./market/contracts";
import { describeAccount, TopstepDirectory, type AccountOption } from "./execution/accounts";
import { runOrderTest } from "./execution/orderTest";
import { ProjectXBroker } from "./execution/projectxBroker";
import { KvStore, openDb } from "./storage/db";
import { Journal } from "./storage/journal";
import { programStatus } from "./topstep/program";
import { rulesFor, RULES_READ_ON } from "./topstep/rules";
import { seedStrategies } from "./strategies/library";

const [command = "start", ...args] = process.argv.slice(2);

const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

let warnedOfShellKeys = false;

function configOrExit(env: Record<string, string | undefined> = Bun.env): AppConfig {
  try {
    // Credentials are taken from .env, so that starting the engine by hand
    // and starting it as a service use the same ones.
    const source = withFileCredentials(env, readEnvFile());
    if (source.overridden.length > 0 && !warnedOfShellKeys) {
      warnedOfShellKeys = true;
      console.error(
        `Using ${source.overridden.join(", ")} from .env. Your shell exports a different value, which is ignored.`
      );
    }
    return loadConfig(source.env);
  } catch (e) {
    console.error(`Configuration error: ${errorMessage(e)}`);
    process.exit(2);
  }
}

// ---------------------------------------------------------------------------

/**
 * Written by `scripts/move.sh export` when this copy has moved to another
 * Mac. Two engines on one account would each spend its whole risk budget,
 * so a copy that has moved away will not trade until the file is removed.
 */
function movedAway(config: AppConfig): string | null {
  const marker = join(config.dataDir, "MOVED");
  if (!existsSync(marker)) return null;
  return readFileSync(marker, "utf8").trim() || "This copy was moved to another computer.";
}

function refuseIfMoved(config: AppConfig): void {
  const moved = movedAway(config);
  if (!moved) return;
  console.error(
    `${moved}\n\nThis copy will not trade: two copies on one account would each spend its whole risk budget.\n` +
      `If the other copy is stopped for good and this one should run again, delete ${join(config.dataDir, "MOVED")}.`
  );
  process.exit(1);
}

async function start(config: AppConfig, simOptions = {}): Promise<void> {
  if (config.symbols.length === 0) {
    console.error(
      `No markets are chosen. Set SYMBOLS in .env to the ones to trade, or run: bun run setup\n` +
        `Available: ${Object.keys(MARKETS).join(", ")}`
    );
    process.exit(2);
  }
  if (config.feed !== "sim") refuseIfMoved(config);
  mkdirSync(config.dataDir, { recursive: true });
  let stopping = false;
  const rt = await buildRuntime(config, {
    ...simOptions,
    onRestartRequest: (why) => {
      if (stopping) return;
      stopping = true;
      console.log(`\n${why}`);
      console.log("Stopping. The background service starts it again; by hand, run: bun run start");
      void rt.stop().finally(() => process.exit(0));
    },
  });

  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`\n${signal} received, shutting down…`);
    await rt.stop().catch((e) => console.error(errorMessage(e)));
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  // A bug must not leave the process half-alive with positions open.
  process.on("uncaughtException", (e) => {
    rt.logger.scope("process").error(`Uncaught exception: ${errorMessage(e)}`);
  });
  process.on("unhandledRejection", (e) => {
    rt.logger.scope("process").error(`Unhandled rejection: ${errorMessage(e)}`);
  });

  await rt.engine.start();
  if (rt.server) console.log(`\nDashboard: ${rt.server.url}\n`);
}

// ---------------------------------------------------------------------------

const KIND: Record<string, string> = {
  combine: "Trading Combine",
  xfa: "Express Funded Account",
  practice: "Practice account",
};
const kindOf = (a: AccountOption): string =>
  a.liveFunded
    ? "Live Funded Account"
    : `${a.type ? KIND[a.type] : "Unknown kind"}${a.size ? ` $${a.size / 1000}K` : ""}`;

const onList = (config: AppConfig, a: AccountOption): boolean =>
  config.topstep.allowedAccounts.includes(a.id);

/**
 * The account the engine trades: of those on its list, the one chosen on
 * the dashboard, else the one configured, else the only one there is.
 */
function accountInUse(config: AppConfig, list: AccountOption[]): AccountOption | undefined {
  mkdirSync(config.dataDir, { recursive: true });
  const db = openDb(dbPath(config));
  const remembered = new KvStore(db).get<string>("selected_account");
  db.close();
  const configured =
    config.topstep.accountId !== undefined ? String(config.topstep.accountId) : undefined;
  const usable = list.filter((a) => onList(config, a) && !a.liveFunded);
  return (
    usable.find((a) => a.id === remembered) ??
    usable.find((a) => a.id === configured) ??
    (usable.length === 1 ? usable[0] : undefined)
  );
}

/** List the accounts on the login, or choose the one to trade. */
async function accounts(config: AppConfig): Promise<void> {
  if (!config.topstep.userName || !config.topstep.apiKey) {
    console.error("Set TOPSTEP_USERNAME and TOPSTEP_API_KEY in .env");
    process.exit(1);
  }
  const client = new ProjectXClient({
    userName: config.topstep.userName,
    apiKey: config.topstep.apiKey,
  });
  const auth = await client.authenticate();
  if (!auth.success) {
    console.error(`Topstep login failed: ${explainLogin(auth.errorCode, auth.error)}`);
    process.exit(1);
  }
  const list = ((await client.searchAccounts(true)).data?.accounts ?? []).map(describeAccount);

  const use = flag("use");
  if (use !== undefined) {
    const chosen = list.find((a) => a.id === use);
    if (!chosen) {
      console.error(`Account ${use} is not among the active accounts: ${list.map((a) => a.id).join(", ")}`);
      process.exit(1);
    }
    if (chosen.liveFunded) {
      console.error(`${chosen.name} is a Live Funded Account, which cannot be traded through the API.`);
      process.exit(1);
    }
    if (!onList(config, chosen)) {
      console.error(
        `${chosen.name} is not on the list of accounts this engine may trade.\n` +
          "If it may, add its id to TOPSTEP_ALLOWED_ACCOUNTS in .env."
      );
      process.exit(1);
    }
    mkdirSync(config.dataDir, { recursive: true });
    const db = openDb(dbPath(config));
    const open = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM trades WHERE status = 'open'")
      .get();
    if (open && open.n > 0) {
      db.close();
      console.error("A position is open. Close it before changing account.");
      process.exit(1);
    }
    new KvStore(db).set("selected_account", chosen.id);
    db.close();
    console.log(`The engine will trade ${chosen.name} (${kindOf(chosen)}) and nothing else.`);
    console.log("Restart the engine if it is running: bash scripts/service.sh restart");
    return;
  }

  const inUse = accountInUse(config, list);
  console.table(
    list.map((a) => ({
      id: a.id,
      name: a.name,
      kind: kindOf(a),
      balance: a.balance.toFixed(2),
      "open to trading": a.canTrade ? "yes" : "no",
      "on the allowed list": onList(config, a) ? "yes" : "no",
      role:
        a.id === inUse?.id
          ? "traded by this engine"
          : a.liveFunded
            ? "cannot be traded through the API"
            : onList(config, a)
              ? "may be traded, not in use"
              : "never traded or touched",
    }))
  );
  if (config.topstep.allowedAccounts.length === 0) {
    // No id is suggested. Which account the engine may trade is for the
    // user to say, and a suggestion could name one that is not theirs to give.
    console.log(
      "No account is on the allowed list, so the engine will trade nothing.\n" +
        "Set TOPSTEP_ALLOWED_ACCOUNTS in .env to the id, or ids, from the table above that it may trade."
    );
    return;
  }
  if (!inUse) {
    console.log("No account is in use. Choose one on the dashboard, or: bun run accounts --use ACCOUNT_ID");
    return;
  }

  // Where the account in use stands, from what the engine has recorded.
  const db = openDb(dbPath(config));
  const journal = new Journal(db, new SystemClock());
  const key = `${config.mode}:${inUse.id}`;
  const settings = journal.getAccount(key)?.settings ?? {};
  const rules = rulesFor(
    settings.type ?? inUse.type ?? "combine",
    settings.size ?? inUse.size ?? 50_000,
    {
      payoutPath: settings.payoutPath ?? config.topstep.payoutPath,
      payoutCapDoubled: settings.payoutCapDoubled ?? config.topstep.payoutCapDoubled,
    }
  );
  const state = new KvStore(db).get<{ balance: number; lossFloor: number }>(`risk_state:${key}`);
  const status = programStatus({
    rules,
    now: Date.now(),
    balance: state?.balance ?? inUse.balance,
    lossFloor: state?.lossFloor ?? rules.startingBalance - rules.maxLossLimit,
    days: journal.dayResults(key),
    payouts: journal.payouts(key),
    reserve: config.risk.payoutReserveUsd ?? rules.maxLossLimit,
  });
  db.close();

  console.log(`\n${inUse.name}: ${status.objective}`);
  const who = { engine: "The engine", you: "You", topstep: "Topstep" };
  for (const n of status.next) console.log(`  ${who[n.who].padEnd(10)} ${n.what}`);
  if (status.payout) {
    const p = status.payout;
    console.log(
      `\n  Payouts taken: ${p.payouts.length}, $${p.totalPaid.toFixed(2)} in all. ` +
        (p.eligible ? `Up to $${p.available} can be requested now.` : `Next: ${p.blockers.join("; ")}.`)
    );
  }
}

/**
 * One controlled round trip through the live broker code, on the account
 * named and no other: enter one contract, read the stop back, move it,
 * close, and check that nothing is left. See docs/OPERATIONS.md.
 */
async function orderTest(config: AppConfig): Promise<void> {
  refuseIfMoved(config);
  if (!config.topstep.userName || !config.topstep.apiKey) {
    console.error("Set TOPSTEP_USERNAME and TOPSTEP_API_KEY in .env");
    process.exit(1);
  }
  const accountId = flag("account");
  if (!accountId) {
    console.error(
      "Say which account to test on: bun run order-test --account ACCOUNT_ID\n" +
        "bun run accounts lists the accounts on the login."
    );
    process.exit(1);
  }
  if (!config.topstep.allowedAccounts.includes(accountId)) {
    console.error(
      `Account ${accountId} is not on the list of accounts this engine may trade.\n` +
        "If it may, add its id to TOPSTEP_ALLOWED_ACCOUNTS in .env."
    );
    process.exit(1);
  }
  const symbol = (flag("symbol") ?? "MNQ").toUpperCase();
  const side = flag("side") ?? "long";
  if (side !== "long" && side !== "short") {
    console.error("--side must be long or short");
    process.exit(1);
  }
  // The test sends one contract, so it is named by contract size ("MNQ").
  // A market's name ("NQ" has both; "BTC") means its smallest size.
  let spec: InstrumentSpec;
  try {
    spec = symbol in INSTRUMENTS && !(symbol in MARKETS) ? contractSpec(symbol) : getInstrument(symbol);
  } catch (e) {
    console.error(errorMessage(e));
    process.exit(1);
  }
  const root = spec.root;
  const instruments = new Map([[root, spec]]);

  const client = new ProjectXClient({
    userName: config.topstep.userName,
    apiKey: config.topstep.apiKey,
    timeout: 30_000,
  });
  const clock = new SystemClock();
  // The broker's own warnings and errors go to the console as they happen.
  const broker = new ProjectXBroker(client, instruments, clock, new Logger(clock, "warn").scope("broker"), {
    accountId: Number(accountId),
    allowedAccounts: config.topstep.allowedAccounts,
    bracketMode: config.topstep.bracketMode,
  });
  const session = { hardCloseMin: config.risk.hardCloseMin, holidays: new Set(config.risk.holidays) };

  // The last one-minute bar, which must be recent: a stale price means the
  // market is not trading, whatever the calendar says.
  const lastPrice = async (contractId: string): Promise<Result<number>> => {
    const end = Date.now();
    const res = await client.retrieveBars({
      contractId,
      live: false,
      startTime: new Date(end - 30 * 60_000).toISOString(),
      endTime: new Date(end).toISOString(),
      unit: 2, // minutes
      unitNumber: 1,
      limit: 60,
      includePartialBar: true,
    });
    if (!res.success || !res.data) return err(res.error ?? "Bars: no response");
    if (!res.data.success) return err(res.data.errorMessage ?? "Bars were refused");
    const last = [...res.data.bars].sort((a, b) => Date.parse(a.t) - Date.parse(b.t)).pop();
    if (!last) return err("The gateway returned no bars for the last 30 minutes");
    const age = Math.round((end - Date.parse(last.t)) / 60_000);
    if (age > 10) return err(`The last bar is ${age} minutes old; the market does not seem to be trading`);
    return ok(last.c);
  };

  // Whether a running engine is sending live orders, and to which account,
  // read from its dashboard. No dashboard means no engine.
  const engineLiveOn = async (): Promise<string | null> => {
    try {
      const res = await fetch(`http://${config.server.host}:${config.server.port}/api/state`, {
        signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) return null;
      const state = (await res.json()) as {
        status?: { mode?: string; account?: { selected?: { id?: string } | null } };
      };
      if (state.status?.mode !== "live") return null;
      return state.status.account?.selected?.id ?? null;
    } catch {
      return null;
    }
  };

  console.log(`Order test: 1 ${root} ${side} on account ${accountId}. No other account is touched.\n`);
  const report = await runOrderTest(
    {
      client,
      broker,
      instruments,
      clock,
      session,
      lastPrice,
      engineLiveOn,
      onStep: (s) => console.log(`  [${s.ok ? "PASS" : "FAIL"}] ${s.name}: ${s.detail}`),
    },
    { accountId, symbol: root, side, allowNonPractice: args.includes("--allow-non-practice") }
  );

  const dir = join(config.dataDir, "order-tests");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${new Date(report.startedAt).toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2));
  const seconds = ((report.finishedAt - report.startedAt) / 1000).toFixed(1);
  console.log(`\n${report.ok ? "Every step passed" : "The test did not pass"} in ${seconds}s. Record: ${file}`);
  if (report.leftovers.positions !== 0 || report.leftovers.orders !== 0) {
    console.error("\nCHECK TOPSTEPX NOW. The account may not be flat.");
  }
  process.exit(report.ok ? 0 : 1);
}

type Level = "ok" | "warn" | "fail" | "info";
const MARK: Record<Level, string> = { ok: "PASS", warn: "WARN", fail: "FAIL", info: "INFO" };

async function doctor(config: AppConfig): Promise<void> {
  let failures = 0;
  const say = (level: Level, what: string, detail = "") => {
    if (level === "fail") failures++;
    console.log(`  [${MARK[level]}] ${what}${detail ? `\n         ${detail}` : ""}`);
  };
  const head = (t: string) => console.log(`\n${t}`);

  head("Configuration");
  const moved = movedAway(config);
  if (moved) say("fail", "This copy has moved to another computer and will not trade", `${moved} Delete ${join(config.dataDir, "MOVED")} only if the other copy is stopped for good.`);
  say("info", `Mode: ${config.mode}, ${config.autonomy === "approve" ? "you approve each trade" : "fully automatic"}`);
  say("info", `Instruments: ${config.symbols.join(", ")}`);
  say("info", `Models: classifier ${config.ai.jevModel}, analyst ${config.ai.analystModel}`);
  say("info", `AI budget: $${config.ai.dailyBudgetUsd} a day, $${config.ai.monthlyBudgetUsd} a month`);

  head("Topstep");
  if (!config.topstep.userName || !config.topstep.apiKey) {
    say("fail", "Credentials", "Set TOPSTEP_USERNAME and TOPSTEP_API_KEY in .env");
  } else {
    // No account is given to the client. Every request names its own.
    const client = new ProjectXClient({
      userName: config.topstep.userName,
      apiKey: config.topstep.apiKey,
    });
    // One attempt only: repeated failed logins can lock an account.
    const auth = await client.authenticate();
    if (!auth.success) {
      say(
        "fail",
        "Login",
        `${explainLogin(auth.errorCode, auth.error)}. Create a new API key in TopstepX under Settings, API, and put it in .env.`
      );
    } else {
      say("ok", "Login");
      const accounts = await client.searchAccounts(true);
      const list = (accounts.data?.accounts ?? []).map(describeAccount);
      const inUse = accountInUse(config, list);
      for (const a of list) {
        const role =
          a.id === inUse?.id
            ? "TRADED BY THIS ENGINE"
            : a.liveFunded
              ? "cannot be traded through the API"
              : onList(config, a)
                ? "on the allowed list, not in use"
                : "not on the allowed list, never traded or touched";
        say(
          a.id === inUse?.id ? "ok" : "info",
          `Account ${a.id} "${a.name}": ${role}`,
          `${kindOf(a)}, balance $${a.balance.toFixed(2)}, ${a.canTrade ? "open to trading" : "closed to trading"}`
        );
      }
      const listed = list.filter((a) => onList(config, a));
      const missing = config.topstep.allowedAccounts.filter((id) => !list.some((a) => a.id === id));
      if (config.topstep.allowedAccounts.length === 0) {
        say(
          "fail",
          "Accounts the engine may trade",
          "None. Set TOPSTEP_ALLOWED_ACCOUNTS in .env to the ids above that it may trade."
        );
      } else {
        say(
          listed.length > 0 ? "ok" : "fail",
          `Accounts the engine may trade: ${listed.map((a) => a.name).join(", ") || "none on this login"}`,
          missing.length ? `Listed but not on this login: ${missing.join(", ")}` : ""
        );
      }
      const named = config.topstep.accountId;
      if (named !== undefined && !config.topstep.allowedAccounts.includes(String(named))) {
        say(
          "warn",
          `TOPSTEP_ACCOUNT_ID names account ${named}, which is not on the allowed list`,
          "It is ignored. Remove it from .env, or add the id to TOPSTEP_ALLOWED_ACCOUNTS if the engine may trade it."
        );
      }
      if (!inUse && listed.length > 0) {
        say(
          "warn",
          "Account in use",
          "None chosen. Choose one on the dashboard, or run: bun run accounts --use ACCOUNT_ID"
        );
      }

      const instruments = buildInstruments(config);
      const resolved = await resolveContracts(client, instruments);
      if (resolved.ok) {
        say(
          "ok",
          "Contracts",
          [...instruments.values()].map((i) => `${i.symbol}${i.root !== i.symbol ? ` (${i.root})` : ""} → ${i.contractId}`).join(", ")
        );
      } else {
        say("fail", "Contracts", resolved.error);
      }

      const others = list.filter((a) => a.id !== inUse?.id && a.type !== "practice");
      if (!config.compliance.crossAccountGuard) {
        say("info", "Other accounts", "Not read. The engine keeps to the accounts on its list.");
      } else if (inUse && others.length > 0) {
        const directory = new TopstepDirectory(client, resolved.ok ? resolved.value : new Map());
        const held = await directory.positionsElsewhere(inUse.id);
        if (held.ok) {
          say(
            "ok",
            `Other accounts can be read (${others.length})`,
            held.value.length
              ? `Holding now: ${held.value.map((h) => `${h.accountName} ${h.side} ${h.size} ${h.root}`).join("; ")}`
              : "None holds a position at the moment"
          );
        } else {
          say("fail", "Other accounts", `${held.error}. The engine will not open trades while it cannot read them.`);
        }
      }

      if (inUse) {
        const r = rulesFor(inUse.type ?? config.topstep.accountType ?? "combine", inUse.size ?? config.topstep.accountSize ?? 50_000, {
          payoutPath: config.topstep.payoutPath,
          payoutCapDoubled: config.topstep.payoutCapDoubled,
          dailyLossLimitEnabled: config.risk.dailyLossLimitEnabled,
          productLimits: config.topstep.productLimits,
        });
        say(
          inUse.type && inUse.size ? "ok" : "warn",
          `Rules: ${kindOf(inUse)}, loss limit $${r.maxLossLimit}, up to ${r.maxMiniEquivalents} contracts`,
          inUse.type && inUse.size
            ? `Read from the account's name. Topstep's rules as published on ${RULES_READ_ON}.`
            : "The account's name does not say what it is. Set it on the dashboard's Account tab."
        );
        if (r.payout) {
          say(
            config.topstep.payoutPath ? "ok" : "warn",
            `Payout path: ${r.payout.path}, up to $${r.payout.cap} a request`,
            config.topstep.payoutPath
              ? ""
              : "Assumed. Set the path chosen at activation on the dashboard's Account tab."
          );
        }
      }
    }
  }

  head("OpenRouter");
  if (!config.ai.apiKey) {
    say("fail", "API key", "Set OPENROUTER_API_KEY in .env");
  } else {
    try {
      const res = await fetch(`${config.ai.baseUrl}/v1/key`, {
        headers: { Authorization: `Bearer ${config.ai.apiKey}` },
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await res.json()) as { data?: Record<string, unknown> };
      const d = body.data ?? {};
      if (!res.ok) {
        say("fail", "API key", `OpenRouter answered HTTP ${res.status}`);
      } else if (typeof d.limit === "number") {
        const remaining = Number(d.limit_remaining ?? 0);
        say(
          remaining > 1 ? "ok" : "fail",
          `Key spending limit: $${d.limit} ${String(d.limit_reset ?? "")}`.trim(),
          remaining > 1
            ? `$${remaining.toFixed(2)} remaining`
            : "The limit is used up. Raise it, or create a key for this bot with its own limit."
        );
      } else {
        say("ok", "API key", "No spending limit is set on this key");
      }
    } catch (e) {
      say("fail", "OpenRouter", errorMessage(e));
    }
  }

  head("News");
  for (const feed of [...DEFAULT_FEEDS, { name: "Economic calendar", url: CALENDAR_URL }]) {
    try {
      const res = await fetch(feed.url, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; tickvision/1.0)" },
        signal: AbortSignal.timeout(12_000),
      });
      say(res.ok ? "ok" : "warn", feed.name, res.ok ? "" : `HTTP ${res.status}`);
    } catch (e) {
      say("warn", feed.name, errorMessage(e));
    }
  }

  head("Compliance");
  const vpn = await detectVpn();
  say(
    vpn.active ? "fail" : vpn.checked ? "ok" : "warn",
    "VPN",
    vpn.active ? `${vpn.detail}. Topstep prohibits trading through a VPN.` : vpn.detail
  );
  const host = detectHost();
  say(host.looksLikeServer ? "fail" : "ok", "Personal device", host.detail);
  say(
    "info",
    "Live trading",
    config.mode === "live"
      ? "On. A Practice account takes every setup as a real order; a Combine or Express Funded account only strategies cleared for real money."
      : "Off: TRADING_MODE=paper keeps every trade on simulated fills. Remove it to trade through Topstep."
  );
  if (config.mode === "live" && config.risk.lossFloorOverride === undefined) {
    say(
      "warn",
      "Maximum Loss Limit level",
      "Enter the figure from your TopstepX dashboard on the Account tab. The API does not report it."
    );
  }

  console.log(
    failures === 0
      ? "\nAll checks passed.\n"
      : `\n${failures} check${failures === 1 ? "" : "s"} failed. See above.\n`
  );
  process.exit(failures === 0 ? 0 : 1);
}

// ---------------------------------------------------------------------------

function backtest(config: AppConfig): void {
  const db = openDb(dbPath(config));
  const journal = new Journal(db, { now: () => Date.now() });
  const instruments = buildInstruments(config);
  const only = flag("strategy");
  // --days 0, the lab's default, is everything stored.
  const days = Number(flag("days") ?? config.lab.historyDays);
  const from = days > 0 ? Date.now() - days * 86_400_000 : 0;

  const stored = journal.listStrategies().filter((s) => s.status !== "retired");
  const specs = (stored.length ? stored.map((s) => s.spec) : seedStrategies()).filter(
    (s) => !only || s.id === only
  );
  if (specs.length === 0) {
    console.error(`No strategy matches "${only}"`);
    process.exit(1);
  }

  const rows: Record<string, string | number>[] = [];
  for (const instrument of instruments.values()) {
    const bars = journal.series(
      instrument.symbol,
      "5m",
      config.feed === "sim" ? 0 : from,
      undefined,
      instrument.tickSize
    );
    if (bars.length < 500) {
      console.log(`${instrument.symbol}: only ${bars.length} bars stored, skipping`);
      continue;
    }
    const snapshots = computeSnapshots(bars, instrument.symbol, "5m");
    for (const spec of specs) {
      const m = runBacktest(bars, snapshots, spec, instrument, "5m").metrics;
      rows.push({
        market: instrument.symbol,
        strategy: spec.id,
        trades: m.trades,
        "win %": (m.winRate * 100).toFixed(0),
        "avg R": m.avgR.toFixed(2),
        "total R": m.totalR.toFixed(1),
        "profit factor": m.profitFactor.toFixed(2),
        "max drawdown R": m.maxDrawdownR.toFixed(1),
        "t-stat": m.tStat.toFixed(2),
        "avg bars held": m.avgBarsHeld,
      });
    }
  }
  if (rows.length === 0) {
    console.log("No price history stored yet. Run the engine first so it can download history.");
  } else {
    console.table(rows);
    console.log(
      "Results include fees and one tick of slippage per fill. A backtest shows what would have\nhappened, not what will. Strategies still have to prove themselves on live data."
    );
  }
  db.close();
}

// ---------------------------------------------------------------------------

/**
 * Years of history from Databento, bought once. Every contract of each
 * market comes as one-minute bars, is stored as traded, resampled to five
 * minutes, and the market's rolls are read from the result. Shows the cost
 * and stops unless --yes is given. See docs/OPERATIONS.md, "Years of history".
 */
async function importHistory(config: AppConfig): Promise<void> {
  const source = withFileCredentials(Bun.env, readEnvFile());
  const apiKey = flag("key") ?? source.env.DATABENTO_API_KEY ?? "";
  // --rebuild buys nothing: the five-minute bars and the rolls are made
  // again from the minute bars already stored, as after an interrupted run.
  const rebuild = args.includes("--rebuild");
  if (!apiKey && !rebuild) {
    console.error(
      "No Databento key. Put DATABENTO_API_KEY=... in .env (made at databento.com/portal/keys) or pass --key."
    );
    process.exit(1);
  }
  const isDay = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(`${d}T00:00:00Z`));

  const all = Object.keys(MARKETS);
  const configured = [...buildInstruments(config).keys()];
  const wanted = flag("markets");
  const markets =
    wanted === "all"
      ? all
      : wanted
        ? wanted.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean)
        : configured;
  const unknown = markets.filter((m) => !all.includes(m));
  if (unknown.length > 0) {
    console.error(`Unknown market(s): ${unknown.join(", ")}. Known: ${all.join(", ")}`);
    process.exit(1);
  }
  /** The tick of the market's prices: its own contract's, or the micro's that reads it */
  const tickOf = (market: string): number =>
    MARKETS[market]?.tickSize ?? 0;

  const databento = new Databento({ apiKey });
  let from = flag("from") ?? CLEAN_FROM;
  let to = flag("to") ?? "";
  if (!rebuild) {
    const range = await databento.range();
    if (!range.ok) {
      console.error(`Could not reach Databento: ${range.error}`);
      process.exit(1);
    }
    from = flag("from") ?? (CLEAN_FROM > range.value.start ? CLEAN_FROM : range.value.start);
    to = flag("to") ?? range.value.end;
    if (!isDay(from) || !isDay(to) || from >= to) {
      console.error(`Days are written YYYY-MM-DD, and --from must be before --to (Databento has ${range.value.start} to ${range.value.end}).`);
      process.exit(1);
    }
    if (from < range.value.start || to > range.value.end) {
      console.error(`Databento has ${range.value.start} to ${range.value.end}; ask within that.`);
      process.exit(1);
    }
  }

  // The two contracts that traded most each day are all a joined history
  // needs; every contract and spread costs several times as much.
  const contracts = args.includes("--all-contracts") ? "all" : "front";
  if (!rebuild) {
    console.log(
      `\nOne-minute bars, ${contracts === "all" ? "every contract" : "the front two contracts by volume"}, ${from} to ${to}:\n`
    );
    const quotes: Record<string, string | number>[] = [];
    let total = 0;
    for (const market of markets) {
      const cost = await databento.cost({ market, start: from, end: to, contracts });
      if (!cost.ok) {
        console.error(`${market}: ${cost.error}`);
        process.exit(1);
      }
      total += cost.value;
      quotes.push({ market, "cost USD": cost.value.toFixed(2) });
    }
    console.table(quotes);
    console.log(`Total: $${total.toFixed(2)}, charged to the Databento account (new accounts carry $125 of credit).`);
  }
  if (!rebuild && !args.includes("--yes")) {
    console.log("\nNothing bought. Run again with --yes to buy it and store it in the database.\n");
    return;
  }

  const db = openDb(dbPath(config));
  const journal = new Journal(db, { now: () => Date.now() });
  const day = (t: number | null) => (t === null ? "-" : new Date(t).toISOString().slice(0, 10));
  const summary: Record<string, string | number>[] = [];
  let failed = false;

  for (const market of markets) {
    const touched = new Set<string>(rebuild ? journal.contractsOf(market) : []);
    if (rebuild) console.log(`\n${market}: rebuilding five-minute bars and rolls from the ${touched.size} contracts stored`);
    let stored = 0;
    let dropped = 0;
    for (const chunk of rebuild ? [] : monthChunks(from, to)) {
      const res = await databento.bars({ market, start: chunk.start, end: chunk.end, contracts });
      if (!res.ok) {
        console.error(`  ${chunk.start} to ${chunk.end}: ${res.error}`);
        failed = true;
        break;
      }
      // A continuous name says nothing about the contract; the exchange's
      // own names are looked up by instrument id, free of charge.
      const unnamed = res.value
        .filter((s) => s.bars[0] && !keyFromExchangeSymbol(market, s.symbol, s.bars[0].t) && s.instrumentId !== null)
        .map((s) => s.instrumentId as number);
      const names = unnamed.length > 0 ? await databento.resolve(unnamed, chunk.start, chunk.end) : null;
      if (names && !names.ok) {
        console.error(`  ${chunk.start} to ${chunk.end}: ${names.error}`);
        failed = true;
        break;
      }
      let n = 0;
      let lost = 0;
      const seen = new Set<string>();
      for (const s of res.value) {
        // An instrument id can name two contracts within one request, so each bar is named by its day.
        const named = nameBars(market, s, s.instrumentId !== null ? names?.value.get(s.instrumentId) : undefined);
        lost += named.dropped; // spreads, and anything the exchange has no name for in this market
        for (const c of named.contracts) {
          journal.upsertBars(c.key, "1m", c.bars);
          touched.add(c.key);
          seen.add(c.key);
          n += c.bars.length;
        }
      }
      stored += n;
      dropped += lost;
      console.log(
        `  ${chunk.start} to ${chunk.end}: ${n.toLocaleString()} bars across ${seen.size} contracts` +
          (lost > 0 ? `, ${lost.toLocaleString()} belonging to none set aside` : "")
      );
    }
    if (touched.size === 0) {
      summary.push({ market, contracts: 0, "1m bars": 0, rolls: 0, from: "-", to: "-" });
      continue;
    }

    // Five-minute bars for each contract, from its minute bars.
    for (const key of touched) {
      journal.upsertBars(key, "5m", resample(journal.getBars(key, "1m"), "5m"));
    }
    // The rolls, from every contract the market has stored.
    const kept = journal.contractsOf(market).map((key) => ({ contractId: key, bars: journal.getBars(key, "5m") }));
    const rec = recordHistory(journal, market, tickOf(market), "5m", kept);
    summary.push({
      market,
      contracts: kept.length,
      "1m bars": stored.toLocaleString(),
      rolls: rec.rolls,
      from: day(rec.from),
      to: day(rec.to),
    });
    if (dropped > 0) console.log(`  (${dropped.toLocaleString()} bars of spreads and other non-contracts left out)`);
  }

  console.log("");
  console.table(summary);
  db.close();
  if (failed) {
    console.log("Some stretches failed. Run the same command again: what is stored is kept, and the rolls are rebuilt from all of it.\n");
    process.exit(1);
  }
  console.log(
    "Stored. The engine reads these as each market's history and keeps them current from the gateway from here on.\nRestart it (bun run service:install, or stop and start it) so it picks the new record up.\n"
  );
}

// ---------------------------------------------------------------------------

/**
 * A strategy's record over the whole history: how often it fired, what one
 * contract would have made, year by year. The same figures as the Strategies
 * tab's Record button.
 */
async function projection(config: AppConfig): Promise<void> {
  const id = flag("strategy");
  const db = openDb(dbPath(config));
  const journal = new Journal(db, { now: () => Date.now() });
  const instruments = buildInstruments(config);
  const stored = journal.listStrategies();
  const rec = id ? stored.find((s) => s.id === id || s.name === id) : undefined;
  if (!rec) {
    console.error(id ? `No strategy "${id}".` : "Say which: --strategy ID");
    console.error(`Known: ${stored.map((s) => s.id).join(", ")}`);
    process.exit(1);
  }
  const session = { hardCloseMin: config.risk.hardCloseMin, holidays: new Set(config.risk.holidays) };
  const markets = marketWindows(journal, instruments, config.lab.historyDays, Date.now());
  if (markets.length === 0) {
    console.log("No price history stored yet.");
    process.exit(1);
  }
  const p = await projectStrategy(journal, rec.spec, markets, session, {
    session,
    noEntryMinutesBeforeClose: config.risk.noEntryMinutesBeforeClose,
    flattenMinutesBeforeClose: config.risk.flattenMinutesBeforeClose,
  });
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  const usd = (v: number) => `${v < 0 ? "-" : "+"}$${Math.abs(v).toFixed(0)}`;
  console.log(`
${p.name} (${p.side}) on ${p.markets.join(", ")}, ${day(p.window.from)} to ${day(p.window.to)}: ${p.window.years} years, ${p.window.tradingDays.toLocaleString()} trading days
`);
  console.log(
    `Fired ${p.frequency.trades.toLocaleString()} times on ${p.frequency.days.toLocaleString()} days: ${p.frequency.perWeek} a week, ${p.frequency.perMonth} a month; longest gap ${p.frequency.longestGapDays} days.`
  );
  if (p.rare) console.log(`!! ${p.rare}`);
  console.log(
    `Average ${p.returns.avgR.toFixed(2)}R, total ${p.returns.totalR.toFixed(1)}R, won ${(p.returns.winRate * 100).toFixed(0)}%, profit factor ${p.returns.profitFactor.toFixed(2)}, max drawdown ${p.returns.maxDrawdownR.toFixed(1)}R.`
  );
  for (const c of p.returns.perContract) {
    console.log(
      `One ${c.symbol}: ${usd(c.total)} in all, ${usd(c.perTradingDay)} a trading day, ${usd(c.perTrade)} a trade; best day ${usd(c.bestDay)}, worst day ${usd(c.worstDay)}, max drawdown ${usd(-c.maxDrawdown)}.`
    );
  }
  console.log("");
  console.table(p.byYear.map((y) => ({ year: y.year, trades: y.trades, days: y.days, "total R": y.totalR.toFixed(1), [`one ${p.returns.perContract[0]?.symbol ?? "contract"}`]: usd(y.usd) })));
  console.log("Best days:  " + p.days.best.map((d) => `${d.day} ${usd(d.usd)}`).join("  "));
  console.log("Worst days: " + p.days.worst.map((d) => `${d.day} ${usd(d.usd)}`).join("  "));
  console.log("\nLast setups:");
  for (const x of p.setups) {
    console.log(`  ${day(x.entryT)} ${x.symbol} ${x.side} ${x.entry} -> ${x.exit} (${x.reason}) ${x.r.toFixed(2)}R ${usd(x.usd)}`);
  }
  console.log("");
  db.close();
}

// ---------------------------------------------------------------------------

/** An audit trail: every trade, why it was taken, and how it behaved. */
function report(config: AppConfig): void {
  const db = openDb(dbPath(config));
  const journal = new Journal(db, { now: () => Date.now() });
  const days = Number(flag("days") ?? 30);
  const since = Date.now() - days * 86_400_000;
  const trades = journal
    .closedTrades({ mode: config.mode, since })
    .sort((a, b) => a.entryT - b.entryT);

  const held = trades.map((t) => ((t.exitT ?? t.entryT) - t.entryT) / 60_000);
  const median = (xs: number[]) => {
    if (xs.length === 0) return 0;
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)] as number;
  };
  const perDay = new Map<string, number>();
  for (const t of trades) perDay.set(t.tradingDay, (perDay.get(t.tradingDay) ?? 0) + 1);
  const pnl = trades.reduce((a, t) => a + (t.pnl ?? 0), 0);
  const usd = (v: number) => `${v < 0 ? "-" : ""}$${Math.abs(v).toFixed(2)}`;

  const lines: string[] = [
    `# Tick Vision trading report`,
    ``,
    `Generated ${new Date().toISOString()}. Covers the last ${days} days, ${config.mode} trading.`,
    ``,
    `## Summary`,
    ``,
    `| | |`,
    `|---|---|`,
    `| Closed trades | ${trades.length} |`,
    `| Net profit and loss | ${usd(pnl)} |`,
    `| Trading days with trades | ${perDay.size} |`,
    `| Most trades in one day | ${perDay.size ? Math.max(...perDay.values()) : 0} |`,
    `| Median holding time | ${median(held).toFixed(0)} minutes |`,
    `| Shortest holding time | ${held.length ? Math.min(...held).toFixed(0) : 0} minutes |`,
    `| Trades held under 1 minute | ${held.filter((h) => h < 1).length} |`,
    ``,
    `## How the system trades`,
    ``,
    `- Signals are evaluated once per closed 5-minute bar. It does not trade on ticks.`,
    `- Every entry carries a stop and a target resting at the broker.`,
    `- Stops are never closer than half an average true range or the instrument's minimum, whichever is wider.`,
    `- ${config.risk.maxTradesPerDay > 0 ? `At most ${config.risk.maxTradesPerDay} trades a day` : "No cap on trades a day"}, at least ${config.compliance.minMinutesBetweenEntries} minutes apart.`,
    `- No entries within ${config.risk.newsBlackoutBeforeMin} minutes before a major scheduled release.`,
    `- All orders originate from the account holder's own computer.`,
    ``,
    `## Trades`,
    ``,
  ];

  for (const t of trades) {
    lines.push(
      `### ${ctDateString(t.entryT)} ${ctTimeString(t.entryT)} CT: ${t.side} ${t.qty} ${t.symbol}`,
      ``,
      `- Strategy: ${t.strategyName}`,
      `- Entry ${t.entryPrice}, initial stop ${t.initialStop}, target ${t.targetPrice}`,
      `- Exit ${t.exitPrice} at ${ctTimeString(t.exitT ?? t.entryT)} CT (${String(t.exitReason).replaceAll("_", " ")}), held ${(((t.exitT ?? t.entryT) - t.entryT) / 60_000).toFixed(0)} minutes`,
      `- Result: ${usd(t.pnl ?? 0)} (${(t.rMultiple ?? 0).toFixed(2)}R), fees ${usd(t.fees ?? 0)}`,
      `- Reason for the trade: ${t.thesis ?? "not recorded"}`,
      ...(t.reflection ? [`- Review afterwards: ${t.reflection}`] : []),
      ``
    );
  }

  const dir = join(config.dataDir, "reports");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `report-${new Date().toISOString().slice(0, 10)}.md`);
  writeFileSync(file, lines.join("\n"));
  console.log(`Wrote ${file} (${trades.length} trades)`);
  db.close();
}

// ---------------------------------------------------------------------------

const rFmt = (x: number | null | undefined) => {
  if (x === null || x === undefined || !Number.isFinite(x)) return "-";
  // what rounds to zero carries no sign
  if (Math.abs(x) < 0.0005) return "0.000R";
  return `${x > 0 ? "+" : ""}${x.toFixed(3)}R`;
};
const oddsFmt = (x: number) =>
  x >= 1000 ? ">1000 to 1" : x >= 1 ? `${x.toFixed(1)} to 1` : `1 to ${(1 / Math.max(x, 1e-6)).toFixed(1)}`;

function printModels(config: AppConfig, db: ReturnType<typeof openDb>): void {
  const { rules } = chooseRules(config);
  const arena = createArena(config, db, new SystemClock(), rules);

  for (const [role, title] of [
    ["entry", "Trade decisions"],
    ["review", "Reviews of open positions"],
  ] as const) {
    const info = arena.championInfo(role);
    const stats = arena.stats(role).sort((a, b) => b.netValue - a.netValue);
    console.log(`\n${title}`);
    console.log(`  In use: ${info.model} (${info.measured ? "measured" : "not yet measured"})`);
    console.log(`  ${info.reason}`);
    if (stats.every((s) => s.graded === 0)) {
      console.log("  No decision has been graded yet.");
      continue;
    }
    console.table(
      stats.map((s) => ({
        model: s.model,
        status: s.status,
        graded: s.graded,
        live: s.live,
        history: s.history,
        "acted %": (s.actRate * 100).toFixed(0),
        "worth/decision": rFmt(s.value),
        "likely range": `${rFmt(s.interval[0])} to ${rFmt(s.interval[1])}`,
        "vs in use": s.vsChampion ? rFmt(s.vsChampion.diff) : "",
        "odds better": s.vsChampion && s.vsChampion.n >= 2 ? oddsFmt(s.vsChampion.evidenceBetter) : "",
        "$/decision": s.avgCostUsd.toFixed(4),
      }))
    );
    if (role === "entry") {
      const champ = stats.find((s) => s.model === info.model);
      if (champ && champ.graded > 0) {
        console.log(
          `  Taking every trade the classifier passed would have been worth ${rFmt(champ.baseline)} a decision; taking none, nothing.`
        );
        if (champ.vsRules && champ.graded >= config.arena.minSamples) {
          const { takeAll, takeNone } = champ.vsRules;
          console.log(
            `  ${info.model}, after its cost: ${rFmt(takeAll.diff)} against taking everything (odds it is better ${oddsFmt(takeAll.evidenceBetter)}), ${rFmt(takeNone.diff)} against taking nothing (${oddsFmt(takeNone.evidenceBetter)}). ${config.arena.evidence} to 1 is required to conclude either.`
          );
        }
      }
    }
  }

  console.log("\nInventing strategies");
  console.table(
    arena.ideationStats(ideationModels(config)).map((s) => ({
      model: s.model,
      asked: s.calls,
      proposed: s.proposals,
      "not valid": s.invalid,
      "passed testing": s.admitted,
      "$/time": s.avgCostUsd.toFixed(4),
    }))
  );

  const changes = arena.changes(10);
  if (changes.length) {
    console.log("\nChanges of model");
    for (const c of changes) {
      console.log(`  ${new Date(c.t).toISOString().slice(0, 16)}  ${c.role}: ${c.from} -> ${c.to}\n    ${c.reason}`);
    }
  }
}

async function aiBacktest(config: AppConfig): Promise<void> {
  if (!config.arena.enabled) {
    console.error("Comparison is switched off (MODEL_ARENA=false).");
    process.exit(1);
  }
  const budget = Number(flag("budget") ?? 10);
  const cases = Number(flag("cases") ?? config.arena.historyCases);
  const after = flag("after");
  const tuned: AppConfig = {
    ...config,
    arena: {
      ...config.arena,
      historyCases: cases,
      historyAfter: after ? Date.parse(after) : config.arena.historyAfter,
    },
  };
  if (after && !Number.isFinite(tuned.arena.historyAfter)) {
    console.error(`--after "${after}" is not a date`);
    process.exit(2);
  }

  mkdirSync(config.dataDir, { recursive: true });
  const rt = await buildRuntime(tuned, { withServer: false, logLevel: "warn" });
  await rt.engine.prepare();

  console.log(
    `Replaying price history through the classifier and ${tuned.arena.entryModels.length} models.\n` +
      `Target: ${cases} opportunities put to every model. Budget: $${budget.toFixed(2)}.\n`
  );

  let spent = 0;
  let why = "done";
  for (;;) {
    const step = await rt.engine.replay.step({
      maxScored: 200,
      maxAsked: 100,
      budgetUsd: Math.max(budget - spent, 0),
      canSpend: () => rt.engine.status().ai.available,
    });
    spent += step.spentUsd;
    const p = rt.engine.replay.progress();
    console.log(
      `  scored ${p.scored} of ${p.cases}, passed ${p.passed}, put to every model ${p.decided} of ${p.target}, spent $${spent.toFixed(2)}`
    );
    why = step.stoppedBy;
    if (step.stoppedBy !== "limit") break;
  }

  const reasons: Record<string, string> = {
    done: "Finished.",
    budget: "Stopped at the budget. Run again to continue where it left off.",
    unavailable: `Stopped: the AI is unavailable (${rt.engine.status().ai.reason ?? "unknown"}).`,
    "no history": "No price history is stored. The engine downloads it on first start.",
  };
  console.log(`\n${reasons[why] ?? why}`);

  const c = rt.engine.replay.classifier();
  if (c.n > 0) {
    console.log(
      `\nClassifier on ${c.n} replayed opportunities:\n` +
        `  separation (AUC) ${c.auc.toFixed(2)}, where 0.50 is a coin flip\n` +
        `  passed ${(c.passRate * 100).toFixed(0)}%; what it passed averaged ${rFmt(c.avgRPassed)}, against ${rFmt(c.avgR)} for everything`
    );
  }

  const change = rt.engine.arena.review("entry");
  if (change) console.log(`\nModel for trade decisions changed to ${change.to}.\n  ${change.reason}`);
  printModels(tuned, rt.db);
  console.log(
    "\nA replay has no news attached and cannot rule out that a model saw this period in\n" +
      "training. Live results are free of both, and are counted separately above."
  );
  await rt.stop();
}

// ---------------------------------------------------------------------------
// connect and setup: put in credentials, and say which accounts may be traded

const hasFlag = (name: string): boolean => process.argv.includes(`--${name}`);
const interactive = (): boolean => Boolean(process.stdin.isTTY) && !hasFlag("clipboard");

/** The commands that read and clear the clipboard here, or null where there are none. */
function clipboardTools(): { paste: string[]; clear: string } | null {
  const has = (cmd: string) => Bun.which(cmd) !== null;
  if (process.platform === "darwin") return { paste: ["pbpaste"], clear: "printf '' | pbcopy" };
  if (process.env.WSL_DISTRO_NAME && has("powershell.exe"))
    return { paste: ["powershell.exe", "-NoProfile", "-Command", "Get-Clipboard"], clear: "printf '' | clip.exe" };
  if (process.env.WAYLAND_DISPLAY && has("wl-paste")) return { paste: ["wl-paste", "-n"], clear: "wl-copy --clear" };
  if (has("xclip")) return { paste: ["xclip", "-o", "-selection", "clipboard"], clear: "printf '' | xclip -selection clipboard" };
  return null;
}

function clearClipboard(): void {
  const tools = clipboardTools();
  if (tools) Bun.spawnSync(["bash", "-c", tools.clear]);
}

/** Read a secret without showing it: from the clipboard, from piped input, or typed unseen. */
async function readSecret(promptText: string, fromClipboard = hasFlag("clipboard")): Promise<string> {
  if (fromClipboard) {
    const tools = clipboardTools();
    if (!tools) {
      console.error("No clipboard tool found here. Run the command without --clipboard and paste the key when asked.");
      process.exit(1);
    }
    return Bun.spawnSync(tools.paste).stdout.toString().trim();
  }
  if (!process.stdin.isTTY) return (await Bun.stdin.text()).trim();
  process.stdout.write(promptText);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((resolve) => {
    let typed = "";
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          process.stdin.off("data", onData);
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdout.write("\n");
          resolve(typed.trim());
          return;
        }
        if (ch === "\u0003") process.exit(130);
        typed = ch === "\u007f" ? typed.slice(0, -1) : typed + ch;
      }
    };
    process.stdin.on("data", onData);
  });
}

const envPath = (): string => join(process.cwd(), ".env");

/** Make .env from .env.example if there is none yet. */
function ensureEnvFile(): void {
  if (existsSync(envPath())) return;
  const example = join(process.cwd(), ".env.example");
  writeFileSync(envPath(), existsSync(example) ? readFileSync(example, "utf8") : "", { mode: 0o600 });
  console.log("Made .env from .env.example.");
}

function saveEnv(updates: Record<string, string>): void {
  if (Object.keys(updates).length === 0) return;
  writeFileSync(envPath(), setEnvValues(readEnvFile() ?? "", updates), { mode: 0o600 });
  console.log(`Saved to .env: ${Object.keys(updates).join(", ")}.`);
}

/**
 * Log in to Topstep with a new key, save it, and say which accounts may be
 * traded. Returns true if .env changed. Exits on a failed login, leaving
 * .env as it was.
 */
async function connectTopstep(config: AppConfig): Promise<boolean> {
  let userName = flag("user") ?? config.topstep.userName ?? "";
  if (!userName && process.stdin.isTTY) userName = prompt("TopstepX username (top right of TopstepX, or your login name):")?.trim() ?? "";
  if (!userName) {
    console.error("A TopstepX username is needed: bun run connect --user NAME");
    process.exit(1);
  }
  let apiKey = "";
  if (hasFlag("keep-key") && config.topstep.apiKey) apiKey = config.topstep.apiKey;
  else {
    if (interactive()) {
      console.log(
        "\nIn TopstepX open Settings, then the API tab. Click Add API Key, then the eye icon, then the copy icon.\n" +
          "(If it says \"User lacks subscription\", the ProjectX API add-on is not on yet; see docs/SETUP.md.)"
      );
    }
    apiKey = await readSecret(`Paste the API key for ${userName} and press Enter (it is not shown): `);
  }
  if (!apiKey) {
    console.error("No API key was given. Copy it in TopstepX (Settings, API) and run: bun run connect --clipboard");
    process.exit(1);
  }

  // One attempt only: repeated failed logins can lock an account.
  const client = new ProjectXClient({ userName, apiKey });
  const auth = await client.authenticate();
  if (!auth.success) {
    console.error(`Topstep login failed: ${explainLogin(auth.errorCode, auth.error)}. .env was not changed.`);
    console.error("Check the username, and that the ProjectX API add-on is active in TopstepX under Settings, API. Then make a new key there.");
    process.exit(1);
  }
  console.log(`Logged in to Topstep as ${userName}.`);
  if (hasFlag("clipboard")) clearClipboard();

  const updates: Record<string, string> = {};
  if (userName !== config.topstep.userName) updates.TOPSTEP_USERNAME = userName;
  if (apiKey !== config.topstep.apiKey) updates.TOPSTEP_API_KEY = apiKey;

  const list = ((await client.searchAccounts(true)).data?.accounts ?? []).map(describeAccount);
  let allowed = config.topstep.allowedAccounts.map(String);
  const show = () =>
    console.table(
      list.map((a) => ({
        id: a.id,
        name: a.name,
        kind: kindOf(a),
        balance: a.balance.toFixed(2),
        "open to trading": a.canTrade ? "yes" : "no",
        "may be traded": a.liveFunded ? "no, Live Funded" : allowed.includes(a.id) ? "yes" : "no",
      }))
    );
  show();

  // No id is ever suggested: which accounts may be traded is for the user to
  // say, and they may trade other accounts on the same login by hand.
  let chosen = flag("allow");
  if (chosen === undefined && interactive()) {
    console.log(
      "\nWhich accounts may the engine trade? It never touches any other, so leave out any you trade yourself.\n" +
        "A Practice account is where it learns; a Combine or Express Funded account gets only proven strategies."
    );
    const answer = prompt(
      `Type the ids from the table, separated by commas${allowed.length ? " (Enter keeps the ones marked yes)" : ""}:`
    )?.trim();
    if (answer) chosen = answer;
  }
  if (chosen !== undefined) {
    const ids = chosen.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    for (const id of ids) {
      const a = list.find((x) => x.id === id);
      if (!a) {
        console.error(`Account ${id} is not an active account on this login. Nothing was changed.`);
        process.exit(1);
      }
      if (a.liveFunded) {
        console.error(`${a.name} is a Live Funded Account, which cannot be traded through the API. Nothing was changed.`);
        process.exit(1);
      }
    }
    if (ids.join(",") !== allowed.join(",")) {
      allowed = ids;
      updates.TOPSTEP_ALLOWED_ACCOUNTS = ids.join(",");
      const pinned = config.topstep.accountId !== undefined ? String(config.topstep.accountId) : "";
      if (pinned && !ids.includes(pinned)) updates.TOPSTEP_ACCOUNT_ID = "";
      show();
    }
  }

  saveEnv(updates);
  if (Object.keys(updates).length === 0) console.log(".env already had these values.");
  if (!list.some((a) => allowed.includes(a.id) && !a.liveFunded)) {
    console.log(
      "\nNo account may be traded yet, so the engine will trade nothing.\n" +
        "Choose from the ids in the table and run: bun run connect --keep-key --allow ID[,ID]"
    );
  }
  return Object.keys(updates).length > 0;
}

function restartService(): void {
  const r = Bun.spawnSync(["bash", "scripts/service.sh", "restart"], { stdout: "inherit", stderr: "inherit" });
  if (r.exitCode !== 0) console.log("The engine is not running as a service yet. Start it with: bun run service:install");
}

async function connect(config: AppConfig): Promise<void> {
  ensureEnvFile();
  const changed = await connectTopstep(config);
  if (changed && !hasFlag("no-restart")) restartService();
}

/** Check an OpenRouter key and save it. Exits on a refused key, leaving .env as it was. */
async function connectOpenRouter(config: AppConfig, fromClipboard = hasFlag("clipboard")): Promise<void> {
  if (!fromClipboard) {
    console.log("Make a key at https://openrouter.ai/settings/keys and give it a monthly limit (about $30 is plenty to start).");
  }
  const key = await readSecret("Paste the OpenRouter key and press Enter (it is not shown): ", fromClipboard);
  if (!key) {
    console.error("No key was given. Copy it at openrouter.ai/settings/keys and run: bun run openrouter --clipboard");
    process.exit(1);
  }
  const res = await fetch(`${config.ai.baseUrl}/v1/key`, { headers: { Authorization: `Bearer ${key}` } });
  if (!res.ok) {
    console.error(`OpenRouter did not accept that key (HTTP ${res.status}). .env was not changed.`);
    process.exit(1);
  }
  if (fromClipboard) clearClipboard();
  saveEnv({ OPENROUTER_API_KEY: key });
}

/**
 * The choices that are the user's alone: which markets, whether to load the
 * example strategies or ask a model for ideas, and whether orders are real.
 * Nothing is chosen for them; Enter keeps what is already set.
 */
async function chooseTrading(config: AppConfig): Promise<void> {
  if (!process.stdin.isTTY) {
    if (config.symbols.length === 0) {
      console.log("Set SYMBOLS in .env to the markets to trade. Available: " + Object.keys(MARKETS).join(", "));
    }
    return;
  }
  const updates: Record<string, string> = {};
  const yesNo = (q: string, now: boolean): boolean => {
    const a = (prompt(`${q} [${now ? "Y/n" : "y/N"}]`) ?? "").trim().toLowerCase();
    return a === "" ? now : a === "y" || a === "yes";
  };

  console.log("\nMarkets you can trade:");
  for (const m of Object.values(MARKETS)) console.log(`  ${m.symbol.padEnd(4)} ${m.name}`);
  for (;;) {
    const keep = config.symbols.length > 0 ? ` (Enter keeps ${config.symbols.join(",")})` : "";
    const a = (prompt(`Which markets should it watch? Type the symbols, separated by commas${keep}:`) ?? "").trim();
    if (!a && config.symbols.length > 0) break;
    const chosen = [...new Set(a.toUpperCase().split(/[\s,]+/).filter(Boolean))];
    const unknown = chosen.filter((c) => !MARKETS[c]);
    if (chosen.length === 0) continue;
    if (unknown.length > 0) {
      console.log(`Not on the list: ${unknown.join(", ")}`);
      continue;
    }
    updates.SYMBOLS = chosen.join(",");
    break;
  }

  console.log(
    "\nThe repository includes example strategies (src/strategies/library.ts). They are examples to read and\n" +
      "adapt, not recommendations, and nothing shows that any of them makes money."
  );
  const examples = yesNo("Load the example strategies into testing?", config.exampleStrategies);
  if (examples !== config.exampleStrategies) updates.EXAMPLE_STRATEGIES = String(examples);
  const ideas = yesNo(
    "Let the AI model propose new strategy ideas for testing, about once a day (uses your OpenRouter budget)?",
    config.lab.aiIdeas
  );
  if (ideas !== config.lab.aiIdeas) updates.AI_STRATEGY_IDEAS = String(ideas);

  console.log(
    "\nOrders. By default it uses simulated fills on real prices and sends nothing to your broker.\n" +
      "In live mode it sends real orders to the accounts you allowed: a Practice account takes every setup;\n" +
      "an evaluation or funded account only strategies that have met the bar for real money (docs/OPERATIONS.md).\n" +
      "You are responsible for those orders and for following your firm's rules (DISCLAIMER.md)."
  );
  const mode = (
    prompt(`Type "live" to send real orders, or press Enter for ${config.mode === "live" ? "live (as now)" : "simulated fills"}:`) ?? ""
  )
    .trim()
    .toLowerCase();
  const nextMode = mode === "live" ? "live" : mode === "" ? config.mode : "paper";
  if (nextMode !== config.mode) updates.TRADING_MODE = nextMode;

  saveEnv(updates);
}

/** First-time setup, start to finish: credentials, accounts, checks, and the background service. */
async function setup(): Promise<void> {
  console.log("Tick Vision setup. Each step can be run again on its own; see docs/SETUP.md.\n");
  ensureEnvFile();

  console.log("Step 1 of 5: Topstep");
  let config = configOrExit();
  if (config.topstep.userName && config.topstep.apiKey && !hasFlag("new-key")) {
    console.log("A Topstep key is already in .env. Checking it…");
    process.argv.push("--keep-key");
  }
  await connectTopstep(config);

  console.log("\nStep 2 of 5: OpenRouter (pays for the AI models)");
  config = configOrExit();
  if (config.ai.apiKey && !hasFlag("new-key")) {
    console.log("An OpenRouter key is already in .env.");
  } else {
    await connectOpenRouter(config, false);
  }

  console.log("\nStep 3 of 5: your choices");
  await chooseTrading(configOrExit());

  console.log("\nStep 4 of 5: checks");
  const doc = Bun.spawnSync(["bun", "run", "src/cli.ts", "doctor"], { stdout: "inherit", stderr: "inherit" });
  if (doc.exitCode !== 0) {
    console.log("\nFix what failed above, then run bun run setup again. Nothing was started.");
    process.exit(1);
  }

  console.log("\nStep 5 of 5: run it in the background");
  if (process.platform !== "darwin") {
    console.log(
      "Start it with: bun run start\n" +
        "Leave that terminal open (tmux or screen work too). Starting it at login is macOS-only for now.\n" +
        `The dashboard will be at http://${config.server.host}:${config.server.port}`
    );
    return;
  }
  const go = interactive() ? (prompt("Start the engine now, and at every login? [Y/n]") ?? "").trim().toLowerCase() : "y";
  if (go === "" || go === "y" || go === "yes") {
    const r = Bun.spawnSync(["bash", "scripts/service.sh", "install"], { stdout: "inherit", stderr: "inherit" });
    if (r.exitCode !== 0) process.exit(1);
    console.log(`\nDone. The dashboard is at http://${config.server.host}:${config.server.port}`);
  } else {
    console.log("Not started. Start it later with: bun run service:install");
  }
}

/** CFTC Rule 4.41: printed after any simulated or hypothetical results. */
function printHypothetical(): void {
  console.log(`\n${HYPOTHETICAL_NOTICE}`);
}

// ---------------------------------------------------------------------------

switch (command) {
  case "start":
    await start(configOrExit());
    break;

  case "demo": {
    const config = configOrExit({
      ...Bun.env,
      FEED: "sim",
      TRADING_MODE: "paper",
      // Use the real AI only when asked; the default costs nothing.
      AI_STUB: Bun.env.DEMO_REAL_AI === "true" ? "false" : "true",
      LAB_INTERVAL_MINUTES: Bun.env.LAB_INTERVAL_MINUTES ?? "240",
    });
    await start(config, {
      simDelayMs: Number(flag("delay") ?? 5),
      simReplayDays: Number(flag("days") ?? 5),
    });
    break;
  }

  case "doctor":
    await doctor(configOrExit());
    break;

  case "backtest":
    backtest(configOrExit());
    printHypothetical();
    break;

  case "report":
    report(configOrExit());
    printHypothetical();
    break;

  case "models": {
    const config = configOrExit();
    const db = openDb(dbPath(config));
    printModels(config, db);
    db.close();
    break;
  }

  case "ai-backtest":
    await aiBacktest(configOrExit());
    printHypothetical();
    process.exit(0);

  case "order-test":
    await orderTest(configOrExit());
    break;

  case "import-history":
    await importHistory(configOrExit());
    break;

  case "projection":
    await projection(configOrExit());
    printHypothetical();
    break;

  case "connect":
    await connect(configOrExit());
    break;

  case "openrouter":
    ensureEnvFile();
    await connectOpenRouter(configOrExit());
    if (!hasFlag("no-restart")) restartService();
    break;

  case "setup":
    await setup();
    break;

  case "accounts":
    await accounts(configOrExit());
    break;

  case "config":
    console.log(JSON.stringify(redactConfig(configOrExit()), null, 2));
    break;

  default:
    console.log(
      [
        "Usage: bun run src/cli.ts <command>",
        "",
        "  start      run the engine and dashboard",
        "  demo       run on synthetic prices with placeholder AI [--days 5] [--delay 5]",
        "  doctor     check credentials, connectivity and compliance",
        "  openrouter put in a new OpenRouter key [--clipboard] [--no-restart]",
        "  setup      first-time setup, step by step: keys, accounts, checks, background service",
        "  connect    put in a new Topstep API key and choose the accounts [--clipboard] [--keep-key] [--user NAME] [--allow ID,ID]",
        "  backtest   backtest strategies over stored history [--strategy id] [--days 60]",
        "  report     write an audit report of trades and reasons [--days 30]",
        "  accounts   list the accounts on the login, and where the one in use stands [--use ACCOUNT_ID]",
        "  models     show how each model has measured up",
        "  ai-backtest  grade the classifier and models on history [--cases 150] [--budget 10] [--after 2026-08-01]",
        "  config     print the active configuration, with secrets removed",
      ].join("\n")
    );
    process.exit(command === "help" ? 0 : 1);
}
