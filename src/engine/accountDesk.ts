/**
 * The account desk.
 *
 * A Topstep login can hold several accounts. The engine may trade only
 * those on its allowed list, and trades one of them at a time: the one
 * selected on the dashboard. This keeps that choice, works out the rules
 * that apply to the account, keeps each account's results and risk state
 * apart, and records payouts.
 *
 * It never places, changes or cancels anything on an account that is not
 * selected, and cannot be pointed at one that is not on the list.
 */

import type { AccountType, AppConfig } from "../core/config";
import type { Clock } from "../core/clock";
import { seededRng } from "../core/random";
import { tradingDay } from "../core/time";
import { err, ok, type InstrumentSpec, type Result, type Side } from "../core/types";
import type { AccountDirectory, AccountOption } from "../execution/accounts";
import type { Broker } from "../execution/broker";
import { PaperBroker } from "../execution/paperBroker";
import type { ScopedLogger } from "../core/logger";
import {
  CAPACITY_CHECKS,
  initialAccountState,
  type AccountState,
  type RiskEngine,
} from "../risk/riskEngine";
import type { KvStore } from "../storage/db";
import type { AccountSettings, Journal } from "../storage/journal";
import {
  checkPriceLimit,
  MARKET_PRICE_LIMITS,
  type PriceLimitStatus,
  priorSettlement,
  rangeOfLastHour,
} from "../topstep/priceLimits";
import { programStatus, type PayoutRecord } from "../topstep/program";
import {
  oppositeElsewhere,
  rulesFor,
  type AccountRules,
  type HeldElsewhere,
} from "../topstep/rules";
import {
  advisePath,
  adviseReserve,
  type PathAdvice,
  type ReserveAdvice,
} from "../topstep/simulate";

const SELECTED_KEY = "selected_account";
const OPTIONS_MAX_AGE_MS = 30_000;
const SETTLEMENT_MAX_AGE_MS = 30 * 60_000;

/** Where a fact about an account came from, for the dashboard. */
export type Source = "dashboard" | "configuration" | "account name" | "assumed";

export interface ResolvedAccount {
  rules: AccountRules;
  lossFloor: number | undefined;
  sources: { type: Source; size: Source; payoutPath: Source | null };
}

export interface AccountView extends AccountOption {
  selected: boolean;
  /** Whether it is on the list of accounts the engine may trade */
  allowed: boolean;
  /** Whether the engine may be pointed at it */
  selectable: boolean;
  /** Why not, when it may not */
  why: string | null;
  /** Whether the engine has traded it before */
  known: boolean;
  resolved: {
    type: AccountType;
    size: number;
    payoutPath: string | null;
    sources: ResolvedAccount["sources"];
  };
}

export interface DeskDeps {
  config: AppConfig;
  clock: Clock;
  kv: KvStore;
  journal: Journal;
  broker: Broker;
  directory: AccountDirectory;
  /**
   * The accounts the engine may trade, by id. Null places no limit, which
   * is for a login the engine was given whole.
   */
  allowedAccounts: string[] | null;
  /** The account to start on when none has been selected before */
  startAccount?: string;
  risk: RiskEngine;
  instruments: Map<string, InstrumentSpec>;
  log: ScopedLogger;
  /** Whether the engine holds a position or has an order waiting on approval */
  busy: () => boolean;
  /** The model whose trade decisions are acted on, for judging what was turned away */
  champion?: () => string | null;
  /** Where the account last selected is remembered; a second desk keeps its own */
  selectionKey?: string;
}

export interface Growth {
  days: number;
  verdict: "not yet" | "no" | "would earn more";
  note: string;
  turnedAway: { check: string; n: number; sumR: number }[];
  n: number;
  sumR: number;
  tStat: number;
  judgedBy: string | null;
  sizeCuts: { trades: number; cut: number; wanted: number; allowed: number };
  payoutCapBinding: boolean;
  cap: number | null;
}

const usd = (x: number) =>
  `${x < 0 ? "-" : ""}$${Math.abs(x).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

export class AccountDesk {
  /** An account is selected and the broker is connected to it */
  ready = false;
  detail = "No account is selected";

  private options: AccountOption[] = [];
  private optionsAt = 0;
  private listError: string | null = null;
  private selected: AccountOption | null = null;
  private sources: ResolvedAccount["sources"] | null = null;

  private held: HeldElsewhere[] = [];
  private heldAt = 0;
  private heldError: string | null = null;

  private settlements = new Map<string, { price: number | null; at: number }>();
  private advice: {
    key: string;
    path: PathAdvice | null;
    reserve: ReserveAdvice;
    borrowed: boolean;
  } | null = null;

  constructor(private deps: DeskDeps) {}

  // -------------------------------------------------------------------------
  // Which account
  // -------------------------------------------------------------------------

  get selectedId(): string | null {
    return this.selected?.id ?? null;
  }

  get selectedName(): string | null {
    return this.selected?.name ?? null;
  }

  private accountKey(id: string): string {
    return `${this.deps.broker.mode}:${id}`;
  }

  private stateKey(id: string): string {
    return `risk_state:${this.accountKey(id)}`;
  }

  private settingsOf(id: string): AccountSettings {
    return this.deps.journal.getAccount(this.accountKey(id))?.settings ?? {};
  }

  /**
   * The rules for an account. What was set on the dashboard wins; then
   * configuration, where it names this account; then the account's own name.
   */
  resolve(option: AccountOption, settings = this.settingsOf(option.id)): ResolvedAccount {
    const { topstep, risk } = this.deps.config;
    const named = topstep.accountId !== undefined;
    const mine = named && String(topstep.accountId) === option.id;
    // Configuration that names no account describes whichever one is in use.
    const env = mine || !named ? topstep : undefined;

    const pick = <T>(
      fromDashboard: T | undefined,
      fromConfig: T | undefined,
      fromName: T | undefined,
      fallback: T
    ): { value: T; source: Source } =>
      fromDashboard !== undefined
        ? { value: fromDashboard, source: "dashboard" }
        : mine && fromConfig !== undefined
          ? { value: fromConfig, source: "configuration" }
          : fromName !== undefined
            ? { value: fromName, source: "account name" }
            : fromConfig !== undefined
              ? { value: fromConfig, source: "configuration" }
              : { value: fallback, source: "assumed" };

    // Unknown account: the tightest limits are assumed, not the loosest.
    const type = pick(settings.type, env?.accountType, option.type, "combine" as AccountType);
    const size = pick(settings.size, env?.accountSize, option.size, 50_000);
    const path = pick(settings.payoutPath, env?.payoutPath, undefined, "standard" as const);

    const rules = rulesFor(type.value, size.value, {
      dailyLossLimitEnabled:
        settings.dailyLossLimit ??
        (mine && risk.dailyLossLimitEnabled ? true : undefined) ??
        option.dailyLossLimit ??
        (env ? risk.dailyLossLimitEnabled : false),
      payoutPath: path.value,
      payoutCapDoubled: settings.payoutCapDoubled ?? (env ? topstep.payoutCapDoubled : false),
      productLimits: topstep.productLimits,
    });
    return {
      rules,
      lossFloor: settings.lossFloor ?? (env ? risk.lossFloorOverride : undefined),
      sources: {
        type: type.source,
        size: size.source,
        payoutPath: rules.payout ? path.source : null,
      },
    };
  }

  private async refreshOptions(force = false): Promise<void> {
    const now = this.deps.clock.now();
    if (!force && this.optionsAt > 0 && now - this.optionsAt < OPTIONS_MAX_AGE_MS) return;
    const res = await this.deps.directory.list();
    this.optionsAt = now;
    if (res.ok) {
      this.options = res.value;
      this.listError = null;
      const current = this.selected && res.value.find((a) => a.id === this.selected?.id);
      if (current) this.selected = current;
    } else {
      this.listError = res.error;
    }
  }

  permits(id: string): boolean {
    const allowed = this.deps.allowedAccounts;
    return allowed === null || allowed.includes(id);
  }

  /**
   * The allowed account real money would go to: a Trading Combine or Express
   * Funded account open to trading, from the last listing. Null when there
   * is none.
   */
  /** Every account on the allowed list, from the last listing, with its kind. */
  allowedListing(): { id: string; name: string; balance: number; type: AccountRules["type"] }[] {
    return this.options
      .filter((o) => this.permits(o.id) && !o.liveFunded)
      .map((o) => ({ id: o.id, name: o.name, balance: o.balance, type: this.resolve(o).rules.type }));
  }

  realMoneyAccount(): { id: string; name: string; rules: AccountRules } | null {
    return this.realMoneyAccounts()[0] ?? null;
  }

  /** Every allowed account real money could go to, from the last listing. */
  realMoneyAccounts(): { id: string; name: string; rules: AccountRules }[] {
    const out: { id: string; name: string; rules: AccountRules }[] = [];
    for (const o of this.options) {
      if (!this.permits(o.id) || o.liveFunded || !o.canTrade) continue;
      const { rules } = this.resolve(o);
      if (rules.type !== "practice") out.push({ id: o.id, name: o.name, rules });
    }
    return out;
  }

  private whyNot(a: AccountOption): string | null {
    if (!this.permits(a.id)) {
      return "Not on the list of accounts this engine may trade";
    }
    if (a.liveFunded) {
      return "Live Funded accounts cannot be traded through the API";
    }
    if (!a.canTrade && this.deps.broker.mode === "live") {
      return "Topstep has this account closed to trading";
    }
    return null;
  }

  async list(force = false): Promise<{
    accounts: AccountView[];
    selected: string | null;
    error: string | null;
    mode: string;
  }> {
    await this.refreshOptions(force);
    const accounts = this.options.map((a) => {
      const r = this.resolve(a);
      const why = this.whyNot(a);
      return {
        ...a,
        selected: a.id === this.selected?.id,
        allowed: this.permits(a.id),
        selectable: why === null,
        why,
        known: this.deps.kv.get(this.stateKey(a.id)) !== undefined,
        resolved: {
          type: r.rules.type,
          size: r.rules.size,
          payoutPath: r.rules.payout?.path ?? null,
          sources: r.sources,
        },
      };
    });
    return {
      accounts,
      selected: this.selectedId,
      error: this.listError,
      mode: this.deps.broker.mode,
    };
  }

  /** At startup: go back to the account last selected, if it is still there. */
  async start(): Promise<void> {
    const { config, kv, log } = this.deps;
    await this.refreshOptions(true);
    if (this.listError) {
      this.detail = `Could not list the accounts: ${this.listError}`;
      log.error(this.detail);
      return;
    }

    const remembered = kv.get<string>(this.deps.selectionKey ?? SELECTED_KEY);
    const configured =
      this.deps.startAccount ??
      (config.topstep.accountId !== undefined ? String(config.topstep.accountId) : undefined);
    // Only accounts on the allowed list are candidates, whatever was
    // remembered or configured.
    const usable = this.options.filter((a) => this.whyNot(a) === null);
    const wanted =
      usable.find((a) => a.id === remembered) ??
      usable.find((a) => a.id === configured) ??
      // With one account there is nothing to choose between.
      (usable.length === 1 ? usable[0] : undefined);

    if (!wanted) {
      const listed = this.options.filter((a) => this.permits(a.id));
      this.detail =
        this.options.length === 0
          ? "No active account was found on this login"
          : listed.length === 0
            ? "No account on this login is on the list this engine may trade. Set TOPSTEP_ALLOWED_ACCOUNTS in .env to the ids it may trade; bun run accounts lists them."
            : usable.length === 0
              ? "None of the accounts this engine may trade is open to trading"
              : `${usable.length} accounts may be traded. Choose one on the dashboard.`;
      log.warn(this.detail);
      return;
    }
    const res = await this.select(wanted.id, "startup");
    if (!res.ok) log.error(`Could not start on ${wanted.name}: ${res.error}`);
  }

  /**
   * Point the engine at an account. Refused while anything is open, so that
   * nothing is left unmanaged on the account being left.
   */
  async select(id: string, by: "you" | "startup" = "you"): Promise<Result<AccountView>> {
    const { broker, journal, kv, clock, risk, log } = this.deps;
    if (this.deps.busy()) {
      return err("A position is open or a trade is waiting for approval. Close it before changing account.");
    }
    await this.refreshOptions(true);
    const option = this.options.find((a) => a.id === id);
    if (!option) return err(`Account ${id} is not among the active accounts`);
    const why = this.whyNot(option);
    if (why) return err(`${option.name}: ${why}`);

    // Leave the account being left exactly as it was.
    if (this.selected) this.persist();
    const wasReady = this.ready;
    this.ready = false;

    const resolved = this.resolve(option);
    const connected = await broker.selectAccount(id, resolved.rules.startingBalance, option.name);
    if (!connected.ok) {
      this.ready = wasReady && broker.accountId === this.selected?.id;
      this.detail = connected.error;
      return connected;
    }

    const key = this.accountKey(id);
    journal.account = key;
    journal.touchAccount(key, id, option.name);

    const now = clock.now();
    const balance = connected.value.balance;
    const stored = kv.get<AccountState>(this.stateKey(id));
    let state: AccountState;
    if (!stored) {
      // First time on this account. Its loss limit may already have moved
      // up with gains made before the engine was pointed at it.
      state = initialAccountState(resolved.rules, now, balance);
      if (balance > resolved.rules.startingBalance) {
        state.lossFloor = Math.max(
          state.lossFloor,
          Math.min(balance - resolved.rules.maxLossLimit, resolved.rules.floorLockBalance)
        );
        state.dayStartCushion = balance - state.lossFloor;
      }
    } else {
      state = { ...initialAccountState(resolved.rules, now, balance), ...stored };
    }

    this.selected = option;
    this.sources = resolved.sources;
    risk.adopt(resolved.rules, state);

    if (stored) {
      if (state.tradingDay !== tradingDay(now)) {
        risk.rollover(now);
        this.sync(balance, true);
        risk.state.dayStartBalance = risk.state.balance;
        risk.state.dayStartCushion = risk.state.balance - risk.state.lossFloor;
        risk.state.dayRealized = 0;
      } else {
        this.sync(balance, true);
      }
    }

    if (resolved.lossFloor !== undefined) {
      risk.state.lossFloor = Math.max(resolved.lossFloor, risk.state.payouts > 0 ? resolved.rules.floorLockBalance : -Infinity);
      risk.state.dayStartCushion = Math.max(risk.state.dayStartBalance - risk.state.lossFloor, 0);
    } else if (broker.mode === "live" && !stored) {
      log.warn(
        `Maximum Loss Limit level for ${option.name} assumed to be ${usd(risk.state.lossFloor)}. Enter the exact figure from your TopstepX dashboard in the account's settings.`
      );
    }

    kv.set(this.deps.selectionKey ?? SELECTED_KEY, id);
    this.ready = true;
    this.detail = `Trading ${option.name}`;
    this.held = [];
    this.heldAt = 0;
    this.advice = null;

    if (by === "you" && broker.mode === "live") {
      risk.halt(`Account changed to ${option.name}. Resume when you are ready to trade it.`, false);
    }
    this.persist();

    const r = resolved.rules;
    log.info(
      `Account ${option.name}: ${r.type === "xfa" ? "Express Funded" : r.type === "combine" ? "Trading Combine" : "Practice"} $${r.size / 1000}K${r.payout ? `, ${r.payout.path} payout path` : ""}. Balance ${usd(risk.state.balance)}, loss limit at ${usd(risk.state.lossFloor)}.`
    );
    const others = this.options.filter((a) => a.id !== id).map((a) => a.name);
    if (others.length > 0) {
      log.info(`Not traded, and never touched: ${others.join(", ")}`);
    }

    const view = (await this.list()).accounts.find((a) => a.id === id) as AccountView;
    return ok(view);
  }

  /** Save what is known about an account. Takes effect at once if it is the one in use. */
  async saveSettings(id: string, settings: AccountSettings): Promise<Result<AccountView>> {
    const { journal, risk, kv } = this.deps;
    await this.refreshOptions();
    const option = this.options.find((a) => a.id === id);
    if (!option) return err(`Account ${id} is not among the active accounts`);
    if (!this.permits(id)) {
      return err(`${option.name} is not on the list of accounts this engine may trade`);
    }

    const key = this.accountKey(id);
    const current = journal.getAccount(key);
    if (!current) journal.touchAccount(key, id, option.name);
    const merged: AccountSettings = { ...(current?.settings ?? {}), ...settings };
    for (const k of Object.keys(merged) as (keyof AccountSettings)[]) {
      if (merged[k] === null || merged[k] === undefined) delete merged[k];
    }

    if (id === this.selected?.id) {
      const before = risk.rules;
      const next = this.resolve(option, merged);
      if (
        (next.rules.type !== before.type || next.rules.size !== before.size) &&
        this.deps.busy()
      ) {
        return err("A position is open. Close it before changing what kind of account this is.");
      }
      journal.saveAccountSettings(key, merged);
      const stored = kv.get<AccountState>(this.stateKey(id));
      const changedKind = next.rules.type !== before.type || next.rules.size !== before.size;
      if (changedKind && !stored?.tradesToday && risk.state.daysTraded === 0) {
        // Nothing has been traded under the old reading, so start clean.
        risk.adopt(next.rules, initialAccountState(next.rules, this.deps.clock.now(), risk.state.balance));
      } else {
        risk.rules = next.rules;
      }
      if (next.lossFloor !== undefined) {
        risk.state.lossFloor = next.lossFloor;
        risk.state.dayStartCushion = Math.max(risk.state.dayStartBalance - next.lossFloor, 0);
      }
      this.sources = next.sources;
      this.advice = null;
      this.persist();
    } else {
      journal.saveAccountSettings(key, merged);
    }
    return ok((await this.list()).accounts.find((a) => a.id === id) as AccountView);
  }

  /** Reconnect to the account in use after the connection was lost. */
  async reconnect(): Promise<boolean> {
    if (!this.selected) {
      await this.start();
      return this.ready;
    }
    const res = await this.deps.broker.connect();
    this.ready = res.ok;
    this.detail = res.ok ? `Trading ${this.selected.name}` : res.error;
    if (res.ok) this.sync(res.value.balance, !this.deps.busy());
    return res.ok;
  }

  persist(): void {
    if (!this.selected) return;
    this.deps.kv.set(this.stateKey(this.selected.id), this.deps.risk.state);
  }

  // -------------------------------------------------------------------------
  // Balance and payouts
  // -------------------------------------------------------------------------

  /**
   * Bring the balance into line with the broker's. On an Express Funded
   * Account, money that left while nothing was open is a payout, not a loss.
   */
  sync(balance: number, flat: boolean): PayoutRecord | null {
    const { risk } = this.deps;
    const p = risk.rules.payout;
    const drop = risk.state.balance - balance;
    if (p && flat && drop >= p.minimum - 0.005) {
      const record = this.applyPayout(drop, "detected");
      // Whatever is left over is ordinary drift.
      risk.syncBalance(balance);
      return record;
    }
    risk.syncBalance(balance);
    return null;
  }

  private applyPayout(amount: number, source: PayoutRecord["source"]): PayoutRecord {
    const { risk, journal, clock, log } = this.deps;
    const now = clock.now();
    const before = risk.state.balance;
    risk.recordPayout(amount, now);
    const record: PayoutRecord = {
      t: now,
      day: tradingDay(now),
      amount,
      balanceBefore: before,
      balanceAfter: risk.state.balance,
      source,
    };
    record.id = journal.insertPayout(record);
    this.advice = null;
    this.persist();
    log.info(
      `Payout of ${usd(amount)} ${source === "detected" ? "found on the account" : "recorded"}. Balance ${usd(risk.state.balance)}; the loss limit is now ${usd(risk.state.lossFloor)} and stays there.`
    );
    return record;
  }

  /**
   * Record a payout requested in the Topstep dashboard. On a live account
   * the broker's balance is what counts, so the payout has to show there.
   */
  async recordPayout(amount: number): Promise<Result<PayoutRecord>> {
    const { risk, broker } = this.deps;
    const p = risk.rules.payout;
    if (!this.selected || !p) {
      return err("Payouts are taken from an Express Funded Account, which this is not.");
    }
    if (!Number.isFinite(amount) || amount < p.minimum) {
      return err(`The smallest payout Topstep makes is ${usd(p.minimum)}.`);
    }
    if (this.deps.busy()) return err("A position is open. Record the payout once it is closed.");

    if (broker instanceof PaperBroker) {
      if (amount > risk.state.balance) {
        return err(`The balance is ${usd(risk.state.balance)}.`);
      }
      broker.withdraw(amount);
      return ok(this.applyPayout(amount, "recorded"));
    }

    const account = await broker.account();
    if (!account.ok) return account;
    const found = this.sync(account.value.balance, true);
    if (found) return ok(found);
    return err(
      `The balance at Topstep is still ${usd(account.value.balance)}. Request the payout in the Topstep dashboard first; the engine records it once the balance changes.`
    );
  }

  // -------------------------------------------------------------------------
  // The program
  // -------------------------------------------------------------------------

  /**
   * What the account's results say about the choices that are the user's to
   * make: which payout path, and how much to leave in the account.
   */
  private measured(): NonNullable<AccountDesk["advice"]> {
    const { risk, journal, config, broker } = this.deps;
    const own = journal.dayResults().filter((d) => d.trades > 0);
    // A new account has no record of its own; the ones before it do.
    const borrowed = own.length < 20;
    const days = (borrowed
      ? journal.dayResultsAcross(broker.mode).filter((d) => d.trades > 0)
      : own
    ).map((d) => d.pnl);

    const key = `${this.selected?.id}:${risk.rules.type}:${risk.rules.payout?.path}:${days.length}`;
    if (this.advice?.key === key) return this.advice;

    const sizing = {
      pctOfCushion: config.risk.riskPerTradePct,
      maxUsd: config.risk.maxRiskPerTradeUsd,
      haltBelow: config.risk.cushionHaltPct * risk.rules.maxLossLimit,
    };
    const shared = {
      size: risk.rules.size,
      capDoubled: config.topstep.payoutCapDoubled,
      sizing,
      runs: 1500,
    };
    const reserve = adviseReserve(
      days,
      risk.rules.payout?.path ?? "standard",
      shared,
      seededRng(20260929)
    );
    this.advice = {
      key,
      borrowed,
      reserve,
      // The path can only be chosen before the account is activated.
      path:
        risk.rules.type === "combine"
          ? advisePath(
              days,
              { ...shared, reserve: reserve.best ?? risk.rules.maxLossLimit },
              seededRng(20260930)
            )
          : null,
    };
    return this.advice;
  }

  /**
   * Balance to leave in the account after a payout: what was configured,
   * else what the account's results favor, else the size of the loss limit.
   */
  get reserve(): number {
    const configured = this.deps.config.risk.payoutReserveUsd;
    if (configured !== undefined) return configured;
    return this.measured().reserve.best ?? this.deps.risk.rules.maxLossLimit;
  }

  get reserveSource(): "configuration" | "measured" | "assumed" {
    if (this.deps.config.risk.payoutReserveUsd !== undefined) return "configuration";
    return this.measured().reserve.best !== null ? "measured" : "assumed";
  }

  /**
   * Whether the account, not the strategies, is what limits earnings. Every
   * opportunity is followed to its outcome whether or not it was taken, so
   * what the account's limits turned away can be added up.
   */
  growth(): Growth {
    const { journal, clock, risk } = this.deps;
    const days = 30;
    const since = clock.now() - days * 86_400_000;
    const champion = this.deps.champion?.() ?? null;

    const turnedAway = journal.turnedAway(since, CAPACITY_CHECKS, champion);
    const n = turnedAway.reduce((a, r) => a + r.n, 0);
    const sumR = turnedAway.reduce((a, r) => a + r.sumR, 0);
    const sumR2 = turnedAway.reduce((a, r) => a + r.sumR2, 0);
    const mean = n ? sumR / n : 0;
    const variance = n > 1 ? Math.max((sumR2 - n * mean * mean) / (n - 1), 0) : 0;
    const tStat = n > 1 && variance > 0 ? mean / Math.sqrt(variance / n) : 0;
    const cuts = journal.sizeCuts(since);

    const p = risk.rules.payout;
    const balance = risk.state.balance;
    const payoutCapBinding = p !== null && p.shareOfBalance * balance > p.cap;

    // A claim is made only on enough refused opportunities, with the
    // outcomes clearly positive: the same bar a strategy has to clear.
    const enough = n >= 30;
    const clear = enough && tStat >= 2 && sumR > 0;
    const usdPerR = this.deps.config.risk.maxRiskPerTradeUsd;
    let verdict: Growth["verdict"];
    let note: string;
    if (!enough && !payoutCapBinding) {
      verdict = "not yet";
      note =
        n === 0
          ? `Nothing the classifier passed has been turned away by the account's limits in the last ${days} days, so there is no sign that another account would earn more.`
          : `${n} opportunities the classifier passed were turned away by the account's limits in the last ${days} days. That is too few to say whether another account would have earned from them.`;
    } else if (clear || payoutCapBinding) {
      verdict = "would earn more";
      const parts: string[] = [];
      if (clear) {
        parts.push(
          `In the last ${days} days the account's limits turned away ${n} opportunities that the classifier passed${champion ? " and the model in use would have taken" : ""}, worth ${sumR >= 0 ? "+" : ""}${sumR.toFixed(1)}R together, about $${Math.round(sumR * usdPerR).toLocaleString("en-US")} at full size (t = ${tStat.toFixed(1)}). Another account could have taken them.`
        );
      }
      if (payoutCapBinding && p) {
        parts.push(
          `The payout cap of $${p.cap.toLocaleString("en-US")}, not the balance, now limits what can be taken out. Each Express Funded Account has its own cap, so a second one would double it.`
        );
      }
      note = parts.join(" ");
    } else {
      verdict = "no";
      note = `In the last ${days} days the account's limits turned away ${n} opportunities that the classifier passed, worth ${sumR >= 0 ? "+" : ""}${sumR.toFixed(1)}R together (t = ${tStat.toFixed(1)}). That is not clearly better than nothing, so on this evidence another account would not have earned more.`;
    }

    return {
      days,
      verdict,
      note,
      turnedAway: turnedAway.map((r) => ({ check: r.check, n: r.n, sumR: r.sumR })),
      n,
      sumR,
      tStat,
      judgedBy: champion,
      sizeCuts: cuts,
      payoutCapBinding,
      cap: p?.cap ?? null,
    };
  }

  program() {
    if (!this.selected) return null;
    const { risk, journal, clock } = this.deps;
    const status = programStatus({
      rules: risk.rules,
      now: clock.now(),
      balance: risk.state.balance,
      lossFloor: risk.state.lossFloor,
      days: journal.dayResults(),
      payouts: journal.payouts(),
      reserve: this.reserve,
    });
    const m = this.measured();
    return {
      ...status,
      accountName: this.selected.name,
      growth: this.growth(),
      advice: {
        path: m.path,
        reserve: m.reserve,
        reserveInUse: this.reserve,
        reserveSource: this.reserveSource,
        /** Whether results from earlier accounts were used for want of its own */
        borrowed: m.borrowed,
      },
    };
  }

  status() {
    return {
      ready: this.ready,
      detail: this.detail,
      selected: this.selected
        ? { id: this.selected.id, name: this.selected.name, sources: this.sources }
        : null,
      /** Accounts it may trade, other than the one in use */
      others: this.options
        .filter((a) => a.id !== this.selected?.id && this.permits(a.id))
        .map((a) => a.name),
      /** Whether a list of allowed accounts is in force */
      listed: this.deps.allowedAccounts !== null,
      guard: {
        enabled: this.deps.config.compliance.crossAccountGuard,
        scope: this.deps.config.compliance.crossAccountScope,
        checkedAt: this.heldAt || null,
        error: this.heldError,
        held: this.held,
      },
    };
  }

  // -------------------------------------------------------------------------
  // The other accounts
  // -------------------------------------------------------------------------

  private get guarding(): boolean {
    return (
      this.deps.config.compliance.crossAccountGuard &&
      this.selected !== null &&
      this.options.some((a) => a.id !== this.selected?.id && a.type !== "practice")
    );
  }

  private async lookElsewhere(maxAgeMs: number): Promise<void> {
    if (!this.selected) return;
    if (this.heldAt > 0 && this.deps.clock.now() - this.heldAt < maxAgeMs) return;
    const res = await this.deps.directory.positionsElsewhere(this.selected.id);
    this.heldAt = this.deps.clock.now();
    if (res.ok) {
      this.held = res.value;
      this.heldError = null;
    } else {
      this.heldError = res.error;
    }
  }

  /**
   * Whether a trade would be opposite a position in another account. When
   * the other accounts cannot be read, the answer is no trade: not knowing
   * is not the same as clear.
   */
  async hedgeCheck(symbol: string, side: Side): Promise<{ ok: boolean; detail: string } | undefined> {
    if (!this.guarding) return undefined;
    await this.lookElsewhere(2000);
    if (this.heldError) {
      return {
        ok: false,
        detail: `Your other accounts could not be read (${this.heldError}), so an opposite position cannot be ruled out`,
      };
    }
    const clash = oppositeElsewhere(
      symbol,
      side,
      this.held,
      this.deps.config.compliance.crossAccountScope
    );
    return clash
      ? {
          ok: false,
          detail: `${clash.accountName} is ${clash.side} ${clash.size} ${clash.root}. Going ${side} ${symbol} here would be hedging across accounts, which Topstep prohibits`,
        }
      : { ok: true, detail: "No opposite position in your other accounts" };
  }

  /**
   * Open positions that another account has since moved opposite to. These
   * are closed: Topstep allows only a brief window to stop being hedged.
   */
  async hedged(open: { symbol: string; root?: string; side: Side }[]): Promise<{ symbol: string; reason: string }[]> {
    if (!this.guarding || open.length === 0) return [];
    await this.lookElsewhere(this.deps.config.compliance.crossAccountPollSec * 1000);
    if (this.heldError) return [];
    const out: { symbol: string; reason: string }[] = [];
    for (const t of open) {
      // Products are compared by the contract held; the trade is named by its market.
      const clash = oppositeElsewhere(
        t.root ?? t.symbol,
        t.side,
        this.held,
        this.deps.config.compliance.crossAccountScope
      );
      if (clash) {
        out.push({
          symbol: t.symbol,
          reason: `${clash.accountName} went ${clash.side} ${clash.root} while this account is ${t.side} ${t.root ?? t.symbol}`,
        });
      }
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Exchange price limits
  // -------------------------------------------------------------------------

  priceLimit(instrument: InstrumentSpec, price: number | null): PriceLimitStatus | undefined {
    if (price === null || !(price > 0)) return undefined;
    const { journal, clock, config } = this.deps;
    const now = clock.now();

    let ref = this.settlements.get(instrument.symbol);
    if (!ref || Math.abs(now - ref.at) > SETTLEMENT_MAX_AGE_MS) {
      // Five-minute bars reach back further than the one-minute bars the
      // feed has recorded since it started.
      const bars = journal.series(instrument.symbol, "5m", now - 4 * 86_400_000, now, instrument.tickSize);
      ref = { price: priorSettlement(bars, now, instrument.group), at: now };
      this.settlements.set(instrument.symbol, ref);
    }
    const minutes = journal.lastSeries(instrument.symbol, "1m", 61, instrument.tickSize);
    const range = rangeOfLastHour(
      minutes.length >= 30
        ? minutes
        : journal.lastSeries(instrument.symbol, "5m", 13, instrument.tickSize),
      now
    );
    return checkPriceLimit({
      group: instrument.group,
      rule: MARKET_PRICE_LIMITS[instrument.symbol],
      price,
      reference: ref.price,
      high60: range?.high ?? null,
      low60: range?.low ?? null,
      margin: config.risk.priceLimitMargin,
    });
  }
}
