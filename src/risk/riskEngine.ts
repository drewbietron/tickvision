/**
 * Risk engine. The final authority over every order.
 *
 * Nothing upstream (scouts, classifier, LLM) can override a decision made
 * here. It enforces the venue's rules with a safety margin, sizes positions
 * from the remaining drawdown cushion, and carries the compliance limits that
 * keep the system's behavior clearly inside Topstep's terms.
 */

import type { AppConfig } from "../core/config";
import {
  isTradableTime,
  minutesToHardClose,
  tradingDay,
  type SessionRules,
  sessionFor,
} from "../core/time";
import type {
  AssetGroup,
  Candidate,
  InstrumentSpec,
  Side,
  TradingMode,
} from "../core/types";
import type { PriceLimitStatus } from "../topstep/priceLimits";
import {
  cpiContractCap,
  isCpi,
  productMaxContracts,
  venueMaxMini,
  type AccountRules,
} from "../topstep/rules";

export interface AccountState {
  balance: number;
  unrealized: number;
  /** Balance level at which the account fails (trailing Maximum Loss Limit) */
  lossFloor: number;
  tradingDay: string;
  dayStartBalance: number;
  /** Cushion above the loss floor at the start of the trading day */
  dayStartCushion: number;
  dayRealized: number;
  tradesToday: number;
  consecutiveLosses: number;
  cooldownUntil: number;
  lastEntryT: number;
  /** Largest single-day profit on record, for the consistency rule */
  bestDayProfit: number;
  /** Trading days, before today, on which a trade was placed */
  daysTraded: number;
  /** Express Funded: net profit on the days since the last payout, before today */
  cycleProfit: number;
  /** Express Funded: payouts taken from this account */
  payouts: number;
  /** Trading day of the last payout request, which does not count toward the next */
  lastPayoutDay: string | null;
  halted: boolean;
  haltReason: string | null;
  /** When set, the halt clears automatically at the next trading day */
  haltUntilDay: string | null;
  /** Trading day for which a human armed live trading */
  armedDay: string | null;
}

export interface OpenExposure {
  /** The contract held, by its exchange root, as the broker reports it: "MNQ" */
  symbol: string;
  /** The market it belongs to ("NQ"), when the engine knows the contract */
  market?: string;
  side: Side;
  qty: number;
  miniEquivalent: number;
  group: AssetGroup;
  /** False for positions the engine did not open itself */
  managed: boolean;
}

export interface NewsWindow {
  /** A high-impact scheduled event is inside the no-entry window */
  blackout: boolean;
  /** A high-impact scheduled event is near enough that size must be capped */
  sizeCap: boolean;
  event?: string;
  minutesUntil?: number;
}

export interface EntryContext {
  now: number;
  mode: TradingMode;
  exposures: OpenExposure[];
  news: NewsWindow;
  vpnActive: boolean;
  /** Multiplier on size from the learning layer and LLM, clamped to [0, 1] here */
  sizeFactor: number;
  /** Whether an account is selected and connected. Absent in tests of the rules alone. */
  account?: { ok: boolean; detail: string };
  /** How near price is to an exchange limit. Absent when it was not measured. */
  priceLimit?: PriceLimitStatus;
  /** Whether the trade would oppose a position in another of the user's accounts */
  hedge?: { ok: boolean; detail: string };
  /**
   * The market's full-size contract, when it trades in two sizes. The size
   * check sends the trade in whole contracts whenever the budget buys at
   * least one, and in the smaller size otherwise.
   */
  vehicle?: InstrumentSpec;
}

export interface RiskCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface RiskDecision {
  allowed: boolean;
  qty: number;
  riskUsd: number;
  checks: RiskCheck[];
  /** First failing check, phrased for the dashboard */
  reason: string;
  /** The failing check's name, for counting what stops trades */
  failedCheck: string | null;
  /** Contracts the risk budget would have bought before the account's limits */
  wantedQty: number;
  /** The account limit that cut the size, if one did */
  limitedBy: "exposure" | "product" | null;
  /** The contract size the order goes in, by exchange root: "NQ" or "MNQ" */
  vehicle: string;
}

/**
 * Checks that fail because the account is full, capped, or done for the
 * day, rather than because the trade is unsafe or the setup unfit. What
 * these refuse is what another account could have taken.
 */
export const CAPACITY_CHECKS: readonly string[] = [
  "size",
  "position_count",
  "one_per_instrument",
  "correlation",
  "trade_count",
  "consistency",
  "winning_day",
  "daily_loss",
  "objective",
];

export type RiskAction =
  | { type: "flatten_all"; reason: string }
  | { type: "halt"; reason: string; untilNextDay: boolean };

/** A position to close ahead of a scheduled release. */
export interface NewsReduction {
  symbol: string;
  reason: string;
}

const money = (x: number) =>
  `${x < 0 ? "-" : ""}$${Math.abs(x).toLocaleString("en-US", {
    maximumFractionDigits: 0,
  })}`;

export function initialAccountState(
  rules: AccountRules,
  now: number,
  balance = rules.startingBalance
): AccountState {
  const lossFloor = Math.min(
    rules.startingBalance - rules.maxLossLimit,
    rules.floorLockBalance
  );
  return {
    balance,
    unrealized: 0,
    lossFloor,
    tradingDay: tradingDay(now),
    dayStartBalance: balance,
    dayStartCushion: balance - lossFloor,
    dayRealized: 0,
    tradesToday: 0,
    consecutiveLosses: 0,
    cooldownUntil: 0,
    lastEntryT: 0,
    bestDayProfit: 0,
    daysTraded: 0,
    cycleProfit: 0,
    payouts: 0,
    lastPayoutDay: null,
    halted: false,
    haltReason: null,
    haltUntilDay: null,
    armedDay: null,
  };
}

export class RiskEngine {
  readonly session: SessionRules;

  constructor(
    public rules: AccountRules,
    private cfg: AppConfig["risk"],
    private compliance: AppConfig["compliance"],
    public state: AccountState
  ) {
    this.session = {
      hardCloseMin: cfg.hardCloseMin,
      holidays: new Set(cfg.holidays),
    };
  }

  /**
   * Take on another account. The state object is kept and refilled, so
   * everything holding a reference to it follows.
   */
  adopt(rules: AccountRules, state: AccountState): void {
    this.rules = rules;
    for (const key of Object.keys(this.state)) {
      delete (this.state as unknown as Record<string, unknown>)[key];
    }
    Object.assign(this.state, state);
  }

  // -------------------------------------------------------------------------
  // Derived values
  // -------------------------------------------------------------------------

  get equity(): number {
    return this.state.balance + this.state.unrealized;
  }

  /** Dollars between current equity and account failure. */
  get cushion(): number {
    return this.equity - this.state.lossFloor;
  }

  /** Today's P&L including open positions. */
  get dayPnl(): number {
    return this.state.dayRealized + this.state.unrealized;
  }

  get totalProfit(): number {
    return this.state.balance - this.rules.startingBalance;
  }

  /** The most the engine will let itself lose today. */
  get dailyLossBudget(): number {
    const fromCushion = this.cfg.dailyLossPctOfCushion * this.state.dayStartCushion;
    const fromVenue =
      this.rules.dailyLossLimit === null
        ? Infinity
        : this.rules.dailyLossLimit * 0.8;
    return Math.max(0, Math.min(fromCushion, fromVenue));
  }

  /**
   * Day profit at which the engine stops opening trades, to keep the best day
   * inside the consistency rule with a margin.
   */
  get dayProfitCap(): number {
    const safety = this.cfg.consistencySafety;
    const pct = this.rules.consistencyPct;
    // Express Funded on the Standard path has no consistency target.
    if (pct === null) return Infinity;

    if (this.rules.profitTarget !== null) {
      return safety * pct * this.rules.profitTarget;
    }
    // Express Funded, Consistency path. A day d keeps the best day inside
    // the limit when d <= pct * (prior + d), prior being the profit already
    // made since the last payout.
    const prior = Math.max(this.state.cycleProfit, 0);
    const fromRule = safety * (pct / (1 - pct)) * prior;
    // Early on there is no prior profit to dilute against; allow a modest day.
    return Math.max(fromRule, 0.25 * this.rules.maxLossLimit);
  }

  /** Combine profit target, raised if the best day would breach consistency. */
  get effectiveProfitTarget(): number | null {
    return this.targetWith(this.state.dayRealized);
  }

  private targetWith(dayProfit: number): number | null {
    const { profitTarget, consistencyPct } = this.rules;
    if (profitTarget === null) return null;
    if (consistencyPct === null) return profitTarget;
    const best = Math.max(this.state.bestDayProfit, dayProfit);
    return Math.max(profitTarget, best / consistencyPct);
  }

  /** Days with a trade, today included. */
  get daysTraded(): number {
    return this.state.daysTraded + (this.state.tradesToday > 0 ? 1 : 0);
  }

  get objectiveMet(): boolean {
    const target = this.effectiveProfitTarget;
    return (
      target !== null &&
      this.totalProfit >= target &&
      this.daysTraded >= (this.rules.minDaysToPass ?? 0)
    );
  }

  /**
   * Whether closing everything now would pass the Combine. The aim there is
   * to pass, so an open gain that reaches the target is taken, not ridden.
   */
  get passWithinReach(): boolean {
    const s = this.state;
    if (this.rules.profitTarget === null || s.unrealized <= 0) return false;
    const target = this.targetWith(s.dayRealized + s.unrealized) as number;
    // Room for fees and slippage on the way out.
    const allowance = 0.02 * this.rules.maxLossLimit;
    return (
      this.totalProfit + s.unrealized - allowance >= target &&
      this.daysTraded >= (this.rules.minDaysToPass ?? 0)
    );
  }

  /**
   * Express Funded, Standard path: a day counts toward a payout at $150 or
   * more. Once a day is comfortably past that, this is how much of it may be
   * put at risk while keeping it a winning day. Infinity when the day is not
   * there yet, or the rule does not apply.
   */
  get winningDayRoom(): number {
    const p = this.rules.payout;
    if (!p || p.winningDaysRequired === null) return Infinity;
    const locked = p.winningDayUsd + this.cfg.winningDayBufferUsd;
    if (this.state.dayRealized < locked) return Infinity;
    return Math.max(this.state.dayRealized - p.winningDayUsd, 0);
  }

  maxMiniAllowed(news: NewsWindow): number {
    const venue = venueMaxMini(this.rules, this.state.dayStartBalance);
    let cap = Math.min(venue, this.cfg.maxMiniEquivalents);
    if (news.sizeCap) cap = Math.min(cap, venue * this.compliance.newsSizeCapPct);
    return cap;
  }

  /**
   * Most contracts of one product that may be held, from every limit that
   * applies to it: the account's, the engine's, the product's own, and those
   * in force around a scheduled release.
   */
  maxContracts(instrument: InstrumentSpec, news: NewsWindow): number {
    const weight = instrument.miniEquivalent;
    let max = Math.floor(this.maxMiniAllowed(news) / weight + 1e-9);
    max = Math.min(
      max,
      productMaxContracts(this.rules, instrument.root, weight, this.state.dayStartBalance)
    );
    if ((news.blackout || news.sizeCap) && isCpi(news.event)) {
      const cpi = cpiContractCap(this.rules, instrument.root);
      if (cpi !== null) max = Math.min(max, cpi);
    }
    return Math.max(max, 0);
  }

  // -------------------------------------------------------------------------
  // State transitions
  // -------------------------------------------------------------------------

  /**
   * Roll into a new trading day. The loss floor trails the end-of-day balance
   * upward and never moves down, locking once it reaches the lock level.
   */
  rollover(now: number): boolean {
    const day = tradingDay(now);
    if (day === this.state.tradingDay) return false;

    const s = this.state;
    const eodBalance = s.balance;
    const trailed = Math.min(
      eodBalance - this.rules.maxLossLimit,
      this.rules.floorLockBalance
    );
    s.lossFloor = Math.max(s.lossFloor, trailed);
    s.bestDayProfit = Math.max(s.bestDayProfit, s.dayRealized);
    if (s.tradesToday > 0) {
      s.daysTraded++;
      // The day a payout is requested does not count toward the next one.
      if (s.lastPayoutDay !== s.tradingDay) s.cycleProfit += s.dayRealized;
    }

    s.tradingDay = day;
    s.dayStartBalance = eodBalance;
    s.dayStartCushion = eodBalance + s.unrealized - s.lossFloor;
    s.dayRealized = 0;
    s.tradesToday = 0;
    s.consecutiveLosses = 0;
    s.cooldownUntil = 0;

    if (s.halted && s.haltUntilDay !== null) {
      s.halted = false;
      s.haltReason = null;
      s.haltUntilDay = null;
    }
    return true;
  }

  recordEntry(now: number): void {
    this.state.tradesToday++;
    this.state.lastEntryT = now;
  }

  recordClose(netPnl: number, now: number): void {
    const s = this.state;
    s.balance += netPnl;
    s.dayRealized += netPnl;
    if (netPnl < 0) {
      s.consecutiveLosses++;
      if (s.consecutiveLosses >= this.cfg.maxConsecutiveLosses) {
        s.cooldownUntil = now + this.cfg.cooldownMinutes * 60_000;
        s.consecutiveLosses = 0;
      }
    } else if (netPnl > 0) {
      s.consecutiveLosses = 0;
    }
  }

  /** Align with the broker's reported balance, which is the source of truth. */
  syncBalance(balance: number): void {
    const drift = balance - this.state.balance;
    this.state.balance = balance;
    this.state.dayRealized += drift;
  }

  /**
   * A payout has been taken. The money leaves the balance without counting
   * as a loss, and the loss limit moves to $0, where Topstep keeps it for
   * the rest of the account's life.
   */
  recordPayout(amount: number, now: number): void {
    const s = this.state;
    s.balance -= amount;
    s.dayStartBalance -= amount;
    s.lossFloor = Math.max(s.lossFloor, this.rules.floorLockBalance);
    s.dayStartCushion = Math.max(s.dayStartBalance - s.lossFloor, 0);
    s.cycleProfit = 0;
    s.payouts++;
    s.lastPayoutDay = tradingDay(now);
  }

  setUnrealized(unrealized: number): void {
    this.state.unrealized = unrealized;
  }

  halt(reason: string, untilNextDay: boolean): void {
    this.state.halted = true;
    this.state.haltReason = reason;
    this.state.haltUntilDay = untilNextDay ? this.state.tradingDay : null;
  }

  resume(): void {
    this.state.halted = false;
    this.state.haltReason = null;
    this.state.haltUntilDay = null;
  }

  arm(now: number): void {
    this.state.armedDay = tradingDay(now);
  }

  disarm(): void {
    this.state.armedDay = null;
  }

  isArmed(now: number): boolean {
    return this.state.armedDay === tradingDay(now);
  }

  // -------------------------------------------------------------------------
  // Pre-trade
  // -------------------------------------------------------------------------

  /**
   * Decide whether a candidate may be traded and at what size. Every check is
   * evaluated and returned, so the dashboard can show exactly why a trade was
   * or was not taken.
   */
  checkEntry(
    candidate: Candidate,
    instrument: InstrumentSpec,
    ctx: EntryContext
  ): RiskDecision {
    const s = this.state;
    const checks: RiskCheck[] = [];
    const add = (name: string, okFlag: boolean, detail: string) =>
      checks.push({ name, ok: okFlag, detail });

    if (ctx.account) add("account", ctx.account.ok, ctx.account.detail);
    add("halt", !s.halted, s.halted ? `Halted: ${s.haltReason}` : "Not halted");

    if (ctx.mode === "live") {
      if (this.compliance.requireDailyArm) {
        add(
          "armed",
          this.isArmed(ctx.now),
          this.isArmed(ctx.now)
            ? "Live trading armed for today"
            : "Live trading has not been armed for today"
        );
      }
      if (this.compliance.blockOnVpn) {
        add(
          "vpn",
          !ctx.vpnActive,
          ctx.vpnActive
            ? "A VPN is connected; Topstep prohibits trading through one"
            : "No VPN detected"
        );
      }
    }

    // A market that keeps shorter hours than the account is held to its own.
    const session = sessionFor(this.session, instrument.hours);
    const tradable = isTradableTime(ctx.now, session);
    const toClose = minutesToHardClose(ctx.now, session);
    add(
      "session",
      tradable && toClose > this.cfg.noEntryMinutesBeforeClose,
      !tradable
        ? instrument.hours
          ? `${instrument.symbol} is outside its trading hours, or it is a holiday`
          : "Market closed or holiday"
        : toClose <= this.cfg.noEntryMinutesBeforeClose
          ? `${toClose} min to the hard close; no new entries`
          : `${toClose} min to the hard close`
    );

    add(
      "news",
      !ctx.news.blackout,
      ctx.news.blackout
        ? `News blackout: ${ctx.news.event ?? "scheduled event"} in ${ctx.news.minutesUntil ?? "?"} min`
        : "No scheduled event in the blackout window"
    );

    add(
      "objective",
      !this.objectiveMet,
      this.objectiveMet
        ? "Profit target reached; standing down to protect it"
        : "Objective not yet met"
    );

    if (ctx.priceLimit) {
      add("price_limit", ctx.priceLimit.ok, ctx.priceLimit.detail);
    }
    if (ctx.hedge) {
      add("other_accounts", ctx.hedge.ok, ctx.hedge.detail);
    }

    const lossBudget = this.dailyLossBudget;
    const lossRemaining = lossBudget + Math.min(this.dayPnl, 0);
    add(
      "daily_loss",
      lossRemaining > 0,
      `Day P&L ${money(this.dayPnl)}; ${money(Math.max(lossRemaining, 0))} of ${money(lossBudget)} daily loss budget left`
    );

    const haltCushion = this.cfg.cushionHaltPct * this.rules.maxLossLimit;
    add(
      "cushion",
      this.cushion > haltCushion,
      `${money(this.cushion)} above the loss floor (minimum ${money(haltCushion)})`
    );

    const cap = this.dayProfitCap;
    add(
      "consistency",
      s.dayRealized < cap,
      Number.isFinite(cap)
        ? `Day profit ${money(s.dayRealized)} vs cap ${money(cap)} for the consistency rule`
        : "No consistency cap"
    );

    if (this.cfg.maxTradesPerDay > 0) {
      add(
        "trade_count",
        s.tradesToday < this.cfg.maxTradesPerDay,
        `${s.tradesToday} of ${this.cfg.maxTradesPerDay} trades used today`
      );
    }

    add(
      "cooldown",
      ctx.now >= s.cooldownUntil,
      ctx.now >= s.cooldownUntil
        ? "No cooldown active"
        : `Cooling down after losses for ${Math.ceil((s.cooldownUntil - ctx.now) / 60_000)} more min`
    );

    const sinceEntryMin = (ctx.now - s.lastEntryT) / 60_000;
    add(
      "entry_spacing",
      s.lastEntryT === 0 || sinceEntryMin >= this.compliance.minMinutesBetweenEntries,
      `Minimum ${this.compliance.minMinutesBetweenEntries} min between entries`
    );

    const sameSymbol = ctx.exposures.find((e) => (e.market ?? e.symbol) === candidate.symbol);
    add(
      "one_per_instrument",
      !sameSymbol,
      sameSymbol
        ? `Already holding ${sameSymbol.symbol}${sameSymbol.managed ? "" : " (position not opened by the engine)"}`
        : "No existing position in this instrument"
    );

    const sameGroup = ctx.exposures.find((e) => e.group === instrument.group);
    add(
      "correlation",
      !sameGroup,
      sameGroup
        ? `Already exposed to ${instrument.group} via ${sameGroup.symbol}`
        : `No existing ${instrument.group} exposure`
    );

    add(
      "position_count",
      ctx.exposures.length < this.cfg.maxConcurrentPositions,
      `${ctx.exposures.length} of ${this.cfg.maxConcurrentPositions} positions open`
    );

    add(
      "stop_distance",
      candidate.riskTicks >= instrument.minStopTicks,
      `Stop ${candidate.riskTicks} ticks (minimum ${instrument.minStopTicks})`
    );

    // Two ticks of slippage allowance so a stop-out lands inside the budget.
    // The stop is counted in the instrument's ticks; a size with a finer
    // tick covers the same distance in more of them.
    const costOf = (spec: InstrumentSpec) =>
      (candidate.riskTicks + 2) * (instrument.tickSize / spec.tickSize) * spec.tickValue + spec.feeRoundTurn;
    let perContract = costOf(instrument);

    const room = this.winningDayRoom;
    if (Number.isFinite(room)) {
      add(
        "winning_day",
        room >= perContract,
        room >= perContract
          ? `Today counts toward a payout at ${money(s.dayRealized)}; only the ${money(room)} above ${money(this.rules.payout?.winningDayUsd ?? 0)} is put at risk`
          : `Today counts toward a payout at ${money(s.dayRealized)}; another trade could undo that`
      );
    }

    // Sizing
    const sizeFactor = Math.min(Math.max(ctx.sizeFactor, 0), 1);
    const budget = Math.min(
      Math.min(
        this.cfg.riskPerTradePct * Math.max(this.cushion, 0),
        this.cfg.maxRiskPerTradeUsd,
        Math.max(lossRemaining, 0)
      ) * sizeFactor,
      room
    );
    const maxMini = this.maxMiniAllowed(ctx.news);
    const usedMini = ctx.exposures.reduce(
      (a, e) => a + e.qty * e.miniEquivalent,
      0
    );
    const roomMini = Math.max(maxMini - usedMini, 0);
    /** Contracts of `spec` the budget buys, and the most the account's limits allow */
    const sizeIn = (spec: InstrumentSpec) => {
      const cost = costOf(spec);
      const wanted = cost > 0 ? Math.floor(budget / cost) : 0;
      const byExposure = Math.floor(roomMini / spec.miniEquivalent + 1e-9);
      const byProduct = this.maxContracts(spec, ctx.news);
      return { wanted, byExposure, byProduct, qty: Math.min(wanted, byExposure, byProduct) };
    };

    // A whole contract carries what ten micros would, for about a third of
    // the fees, so a trade goes in whole contracts whenever the budget buys
    // at least one. Topstep's rules around releases can bar minis while
    // allowing micros; then, as when the budget is short of one, the micros
    // carry it. `instrument` is the market in its smallest size.
    let vehicle = instrument;
    let size = sizeIn(instrument);
    const mini = this.cfg.preferMini ? ctx.vehicle : undefined;
    if (mini && mini.root !== instrument.root) {
      const inMinis = sizeIn(mini);
      if (inMinis.qty >= 1) {
        vehicle = mini;
        size = inMinis;
        perContract = costOf(mini);
      }
    }
    const { wanted: wantedQty, byExposure: maxQtyByExposure, byProduct: maxQtyByProduct } = size;
    const capped = wantedQty > size.qty;
    const qty = size.qty;
    const micros = vehicle !== instrument ? Math.round(qty * (vehicle.miniEquivalent / instrument.miniEquivalent)) : 0;

    add(
      "size",
      qty >= 1,
      qty >= 1
        ? `${qty} ${vehicle !== instrument ? `${vehicle.root}, whole mini${qty === 1 ? "" : "s"} in place of ${micros} ${instrument.root}` : `contract${qty === 1 ? "" : "s"}`}, risking ${money(qty * perContract)} of a ${money(budget)} budget${capped ? (maxQtyByProduct < maxQtyByExposure ? ` (capped by Topstep's limit of ${maxQtyByProduct} on ${vehicle.root})` : " (capped by exposure limit)") : ""}`
        : maxQtyByProduct < 1
          ? `Topstep's limit on ${instrument.root} is ${maxQtyByProduct} at present`
          : maxQtyByExposure < 1
            ? `Exposure limit reached (${usedMini.toFixed(1)} of ${maxMini.toFixed(1)} mini-equivalents)`
            : `Budget ${money(budget)} is below the ${money(perContract)} this stop risks per contract`
    );

    const failed = checks.find((c) => !c.ok);
    return {
      allowed: !failed,
      qty: failed ? 0 : qty,
      riskUsd: failed ? 0 : qty * perContract,
      checks,
      reason: failed ? failed.detail : "All risk checks passed",
      failedCheck: failed?.name ?? null,
      wantedQty,
      limitedBy: capped ? (maxQtyByProduct < maxQtyByExposure ? "product" : "exposure") : null,
      vehicle: vehicle.root,
    };
  }

  // -------------------------------------------------------------------------
  // Continuous monitoring
  // -------------------------------------------------------------------------

  /**
   * Why a position in this market must be closed now on account of its own
   * hours, or null. The grains and livestock close early in the afternoon;
   * the account's own close is handled by `monitor`.
   */
  marketClosing(now: number, instrument: InstrumentSpec): string | null {
    if (!instrument.hours) return null;
    const session = sessionFor(this.session, instrument.hours);
    if (!isTradableTime(now, session)) return `${instrument.symbol} is outside its trading hours`;
    const toClose = minutesToHardClose(now, session);
    return toClose <= this.cfg.flattenMinutesBeforeClose ? `${instrument.symbol} closes for the day in ${toClose} min` : null;
  }

  /**
   * Conditions that require action regardless of any open trade's own plan.
   * Called on every price update and timer tick.
   */
  monitor(now: number, hasOpenPositions: boolean): RiskAction[] {
    const actions: RiskAction[] = [];
    const s = this.state;

    const tradable = isTradableTime(now, this.session);
    const toClose = minutesToHardClose(now, this.session);
    if (
      hasOpenPositions &&
      (!tradable || toClose <= this.cfg.flattenMinutesBeforeClose)
    ) {
      actions.push({
        type: "flatten_all",
        reason: tradable
          ? `Flattening ${toClose} min before the hard close`
          : "Market closed for this account; flattening",
      });
    }

    if (hasOpenPositions && this.rules.profitTarget !== null) {
      if (this.objectiveMet) {
        actions.push({
          type: "flatten_all",
          reason: "Profit target reached; closing what is open to keep it",
        });
      } else if (this.passWithinReach) {
        actions.push({
          type: "flatten_all",
          reason: "Closing now reaches the profit target; taking the gain to pass",
        });
      }
    }

    // Flatten is re-issued for as long as positions remain open, so a failed
    // flatten is retried; the halt is issued once.
    const haltCushion = this.cfg.cushionHaltPct * this.rules.maxLossLimit;
    if (this.cushion <= haltCushion) {
      if (hasOpenPositions) {
        actions.push({
          type: "flatten_all",
          reason: `Only ${money(this.cushion)} above the loss floor`,
        });
      }
      const alreadyHaltedIndefinitely = s.halted && s.haltUntilDay === null;
      if (!alreadyHaltedIndefinitely) {
        actions.push({
          type: "halt",
          reason: `Cushion ${money(this.cushion)} fell to the ${money(haltCushion)} safety margin above the Maximum Loss Limit`,
          untilNextDay: false,
        });
      }
    }

    const budget = this.dailyLossBudget;
    if (budget > 0 && this.dayPnl <= -budget) {
      if (hasOpenPositions) {
        actions.push({
          type: "flatten_all",
          reason: `Daily loss budget of ${money(budget)} reached`,
        });
      }
      if (!s.halted) {
        actions.push({
          type: "halt",
          reason: `Day P&L ${money(this.dayPnl)} reached the daily loss budget of ${money(budget)}`,
          untilNextDay: true,
        });
      }
    }

    return actions;
  }

  /**
   * Positions too large to carry into a major scheduled release. Topstep
   * prohibits trading full size into one, and caps some products around CPI.
   * Only positions the engine opened are returned, and only before the
   * release: afterwards the move has happened.
   */
  newsReductions(
    exposures: OpenExposure[],
    instruments: Map<string, InstrumentSpec>,
    newsFor: (group: AssetGroup) => NewsWindow
  ): NewsReduction[] {
    const out: NewsReduction[] = [];
    for (const e of exposures) {
      if (!e.managed) continue;
      const spec = instruments.get(e.symbol);
      if (!spec) continue;
      const news = newsFor(e.group);
      if (!news.blackout || (news.minutesUntil ?? -1) < 0) continue;
      const max = this.maxContracts(spec, { ...news, sizeCap: true });
      if (e.qty > max) {
        out.push({
          // The trade is managed under its market; the reason names the contract held.
          symbol: e.market ?? e.symbol,
          reason: `${e.qty} ${e.symbol} is above the ${max} allowed into ${news.event ?? "a major release"}`,
        });
      }
    }
    return out;
  }

  /** Summary for the dashboard. */
  snapshot(now: number) {
    const s = this.state;
    const target = this.effectiveProfitTarget;
    return {
      accountType: this.rules.type,
      accountSize: this.rules.size,
      balance: s.balance,
      equity: this.equity,
      unrealized: s.unrealized,
      dayPnl: this.dayPnl,
      dayRealized: s.dayRealized,
      totalProfit: this.totalProfit,
      lossFloor: s.lossFloor,
      cushion: this.cushion,
      maxLossLimit: this.rules.maxLossLimit,
      dailyLossBudget: this.dailyLossBudget,
      venueDailyLossLimit: this.rules.dailyLossLimit,
      profitTarget: target,
      objectiveMet: this.objectiveMet,
      dayProfitCap: Number.isFinite(this.dayProfitCap) ? this.dayProfitCap : null,
      bestDayProfit: Math.max(s.bestDayProfit, s.dayRealized),
      consistencyPct: this.rules.consistencyPct,
      daysTraded: this.daysTraded,
      floorLocked: s.lossFloor >= this.rules.floorLockBalance,
      payoutPath: this.rules.payout?.path ?? null,
      winningDayUsd: this.rules.payout?.winningDaysRequired ? this.rules.payout.winningDayUsd : null,
      winningDayLocked: Number.isFinite(this.winningDayRoom),
      productLimits: this.rules.productLimits,
      tradesToday: s.tradesToday,
      /** Null when there is no cap */
      maxTradesPerDay: this.cfg.maxTradesPerDay > 0 ? this.cfg.maxTradesPerDay : null,
      venueMaxMini: venueMaxMini(this.rules, s.dayStartBalance),
      engineMaxMini: this.cfg.maxMiniEquivalents,
      halted: s.halted,
      haltReason: s.haltReason,
      cooldownUntil: s.cooldownUntil > now ? s.cooldownUntil : null,
      armed: this.isArmed(now),
      /** Whether live orders wait for a human to arm each trading day (REQUIRE_DAILY_ARM) */
      armRequired: this.compliance.requireDailyArm,
      tradingDay: s.tradingDay,
      tradable: isTradableTime(now, this.session),
      minutesToHardClose: minutesToHardClose(now, this.session),
    };
  }
}
