/**
 * Engine: the orchestrator.
 *
 * On every closed signal bar it runs the pipeline for each instrument:
 *
 *   scouts  ->  Jev gate  ->  LLM analyst  ->  risk engine  ->  execution
 *   (free)      (~$0.00003)   (~$0.04)         (final say)
 *
 * Every opportunity is recorded with the furthest stage it reached and the
 * reason it stopped there, which is what the dashboard shows as "why it did
 * or did not trade". Every opportunity is also followed to its hypothetical
 * outcome, which is what the system learns from.
 */

import { estimateCost, type OpenRouterClient } from "../clients/openrouter";
import type { Clock } from "../core/clock";
import type { AppConfig } from "../core/config";
import { errorMessage, type Logger, type ScopedLogger } from "../core/logger";
import { seededRng, type Rng } from "../core/random";
import {
  ctParts,
  ctTimeString,
  isTradableTime,
  minutesToHardClose,
  tradingDay,
  sessionFor,
} from "../core/time";
import {
  err,
  ok,
  TIMEFRAME_MS,
  type Bar,
  type Candidate,
  type ExitReason,
  type FeatureSnapshot,
  type InstrumentSpec,
  type ManagementPlan,
  type Result,
  type Side,
} from "../core/types";
import type { Broker, BrokerPosition } from "../execution/broker";
import { TradeManager } from "../execution/tradeManager";
import { FeatureEngine } from "../features/featureEngine";
import { describeContext } from "../features/regime";
import {
  Analyst,
  entryPrompt,
  REVIEW_ESCALATE_BELOW,
  reviewPrompt,
  type Briefing,
  type EntryDecision,
} from "../intelligence/analyst";
import { JevGate, type GateInput, type TrackRecord } from "../intelligence/jevGate";
import { NewsService } from "../intelligence/news";
import { AiBacktest } from "../learning/aiBacktest";
import type { ArenaRole, ModelArena } from "../learning/arena";
import { Bandit } from "../learning/bandit";
import {
  fitCalibration,
  type CalibrationModel,
  type LabeledPoint,
} from "../learning/calibration";
import { Lab } from "../learning/lab";
import { Lessons } from "../learning/lessons";
import { DEFAULT_PRODUCTION, judgeProduction, type ProductionVerdict } from "../learning/production";
import { ShadowTracker } from "../learning/shadow";
import { findSimilar } from "../learning/similar";
import { BarAggregator } from "../market/bars";
import { keyFromGatewayId, previousContracts } from "../market/continuous";
import { dataContract, type MarketFeed } from "../market/feed";
import { ensureCurrentContract, recordHistory } from "../market/history";
import {
  initialAccountState,
  RiskEngine,
  type EntryContext,
  type NewsWindow,
  type OpenExposure,
  type RiskDecision,
} from "../risk/riskEngine";
import { describeAccount, FixedDirectory, type AccountDirectory } from "../execution/accounts";
import type { AccountSettings } from "../storage/journal";
import { productMaxContracts, venueMaxMini, type AccountRules } from "../topstep/rules";
import { AccountDesk } from "./accountDesk";
import { Book } from "./book";
import { KvStore, type Db } from "../storage/db";
import { Journal, type StrategyRecord, type TradeRow } from "../storage/journal";
import { buildCandidate } from "../strategies/dsl";
import { seedStrategies } from "../strategies/library";
import { createArena, ideationModels } from "./arenaSetup";
import { detectVpn, type VpnStatus } from "./compliance";

/** A directory holding one account, named the way Topstep names that kind. */
function soleAccount(rules: AccountRules): AccountDirectory {
  const k = `${rules.size / 1000}K`;
  const name =
    rules.type === "xfa" ? `EXPRESS-${k}-PAPER` : rules.type === "practice" ? `PRACTICE-${k}` : `${k}TC-PAPER`;
  return new FixedDirectory([
    describeAccount({ id: "paper", name, balance: rules.startingBalance, canTrade: true }),
  ]);
}

/** Days asked of the gateway for a market nothing is stored about; it serves about 60 */
const GATEWAY_HISTORY_DAYS = 180;
const SIGNAL_TF = "5m" as const;
const SIGNAL_MS = TIMEFRAME_MS[SIGNAL_TF];

interface SymbolState {
  instrument: InstrumentSpec;
  /** The market, which is the instrument's symbol: "NQ" */
  market: string;
  /** The storage key of the contract its bars are recorded under, e.g. "NQZ26" */
  dataKey: string;
  /** The market's full-size contract, when it trades in two sizes and the instrument is the smaller */
  vehicle: InstrumentSpec | null;
  features: FeatureEngine;
  aggregator: BarAggregator;
  snapshot: FeatureSnapshot | null;
  price: number | null;
  priceT: number;
  /** Last signal time per strategy, for cooldowns */
  lastSignal: Map<string, number>;
  recent: Bar[];
}

export interface PendingApproval {
  candidateId: number;
  candidate: Candidate;
  qty: number;
  /** The contract size the quantity is in, by exchange root: "NQ" or "MNQ" */
  vehicle: string;
  riskUsd: number;
  thesis: string;
  plan: ManagementPlan;
  lessonsUsed: number[];
  confidence: number;
  createdAt: number;
  expiresAt: number;
}

export interface EngineDeps {
  config: AppConfig;
  clock: Clock;
  db: Db;
  feed: MarketFeed;
  broker: Broker;
  ai: OpenRouterClient;
  /** The classifier's client, with a budget of its own; `ai` when not given */
  classifier?: OpenRouterClient;
  logger: Logger;
  instruments: Map<string, InstrumentSpec>;
  /** The full-size contract of each market that trades in two sizes, by market */
  vehicles?: Map<string, InstrumentSpec>;
  /** Rules to start from. Those of the account selected replace them. */
  rules: AccountRules;
  /** The user's accounts. Read only. Left out, there is one, described by `rules`. */
  directory?: AccountDirectory;
  /**
   * The accounts the engine may trade. Left out, the list in the
   * configuration applies.
   */
  allowedAccounts?: string[];
  /** The account to start on when none has been selected before */
  startAccount?: string;
  /**
   * Looks up the active contract for each instrument again and says which
   * changed. The engine cannot follow a roll while running: it asks to be
   * restarted, and comes back on the new contracts with history joined
   * across the roll.
   */
  checkContracts?: () => Promise<string[]>;
  /** Called when the engine should be restarted, as after a contract roll */
  requestRestart?: (why: string) => void;
  /** Called to re-adopt a live position after a restart */
  adoptTrade?: (t: TradeRow) => Result<void>;
  vpnCheck?: () => Promise<VpnStatus>;
  /** Wait for background jobs inside tick(); used by replays and tests */
  awaitJobs?: boolean;
  /**
   * A broker for another account, and what re-adopts its positions after a
   * restart. With it, and with `openDb`, real-money accounts on the allowed
   * list are traded beside a Practice account; see book.ts.
   */
  bookBroker?: (accountId: string) => { broker: Broker; adopt?: (t: TradeRow) => Result<void> };
  /** Another connection to the engine's database, for a second account's records */
  openDb?: () => Db;
}

interface Job {
  name: string;
  everyMs: number;
  lastRun: number;
  running: boolean;
  run: () => Promise<void>;
}

export class Engine {
  readonly journal: Journal;
  readonly kv: KvStore;
  readonly risk: RiskEngine;
  readonly bandit: Bandit;
  readonly lessons: Lessons;
  readonly shadow: ShadowTracker;
  readonly trades: TradeManager;
  readonly gate: JevGate;
  readonly analyst: Analyst;
  readonly news: NewsService;
  readonly lab: Lab;
  readonly arena: ModelArena;
  readonly replay: AiBacktest;
  readonly desk: AccountDesk;
  /** Real-money accounts traded beside the Practice account; empty otherwise */
  readonly books: Book[] = [];

  private readonly log: ScopedLogger;
  private readonly symbols = new Map<string, SymbolState>();
  private readonly tradables: Map<string, InstrumentSpec>;
  private readonly approvals = new Map<number, PendingApproval>();
  private readonly jobs: Job[] = [];

  private calibration: CalibrationModel | null = null;
  private calibrationSource: "live" | "history" = "live";
  private calibrationAt = 0;
  /** Which promoted strategies clear the bar for real orders; see production.ts */
  private production: { at: number; verdicts: ProductionVerdict[]; cleared: Set<string> } = {
    at: 0,
    verdicts: [],
    cleared: new Set(),
  };
  private positions: BrokerPosition[] = [];
  private positionsAt = 0;
  private vpn: VpnStatus = { active: false, checked: false, detail: "Not checked yet" };
  private briefing: (Briefing & { at: number; session: string }) | null = null;
  private brokerOk = false;
  private brokerDetail = "Not connected";
  private feedOk = false;
  private lastEquityAt = 0;
  private started = false;
  private startedAt = 0;
  private reflections: Promise<void> = Promise.resolve();
  /** Background questions put to models other than the one being acted on */
  private comparisons: Promise<void> = Promise.resolve();
  private readonly rng: Rng;
  private readonly failures = new Map<
    string,
    { count: number; until: number; strikes: number }
  >();
  private processing: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(private deps: EngineDeps) {
    const { config, clock, db, broker, ai, logger, instruments, rules } = deps;
    // Every contract size an order may go in, by exchange root.
    this.tradables = new Map(
      [...instruments.values(), ...(deps.vehicles ?? new Map<string, InstrumentSpec>()).values()].map(
        (v) => [v.root, v] as const
      )
    );
    this.log = logger.scope("engine");
    this.journal = new Journal(db, clock);
    this.kv = new KvStore(db, () => clock.now());

    // Nothing is traded on these: the account desk replaces them with the
    // rules and state of the account selected.
    this.risk = new RiskEngine(
      rules,
      config.risk,
      config.compliance,
      initialAccountState(rules, clock.now())
    );

    this.bandit = new Bandit(db, clock);
    this.lessons = new Lessons(db, clock);
    this.shadow = new ShadowTracker(this.journal, instruments, this.risk.session, {
      flattenMinutesBeforeClose: config.risk.flattenMinutesBeforeClose,
    });
    this.trades = new TradeManager(
      broker,
      this.journal,
      this.risk,
      this.bandit,
      this.lessons,
      this.tradables,
      clock,
      logger.scope("trades")
    );
    this.desk = new AccountDesk({
      config,
      clock,
      kv: this.kv,
      journal: this.journal,
      broker,
      directory: deps.directory ?? soleAccount(rules),
      // Without a login there is one account, and it is the engine's own.
      allowedAccounts: deps.directory
        ? (deps.allowedAccounts ?? config.topstep.allowedAccounts)
        : null,
      startAccount: deps.startAccount,
      risk: this.risk,
      instruments,
      log: logger.scope("account"),
      busy: () => this.trades.openTrades().length > 0 || this.approvals.size > 0,
      champion: () => this.arena.champion("entry"),
    });
    const classifier = deps.classifier ?? ai;
    this.gate = new JevGate(classifier, config.ai.jevModel, config.pipeline);
    this.analyst = new Analyst(ai, config.ai, classifier);
    this.news = new NewsService(this.journal, classifier, clock, logger.scope("news"), {
      jevModel: config.ai.jevModel,
    });
    const a = config.arena;
    this.arena = createArena(config, db, clock, rules);
    this.rng = seededRng((clock.now() & 0x7fffffff) ^ 0x51f15e);
    const researchers = ideationModels(config);

    this.lab = new Lab({
      journal: this.journal,
      bandit: this.bandit,
      lessons: this.lessons,
      analyst: this.analyst,
      instruments,
      clock,
      log: logger.scope("lab"),
      config: config.lab,
      minAvgHoldBars: config.compliance.minAvgHoldBars,
      backtestOptions: {
        session: this.risk.session,
        noEntryMinutesBeforeClose: config.risk.noEntryMinutesBeforeClose,
        flattenMinutesBeforeClose: config.risk.flattenMinutesBeforeClose,
      },
      aiAvailable: () => ai.status().available,
      pickModel: () =>
        this.arena.pickIdeationModel(researchers, this.rng, (m) => estimateCost(m, 4200, 2500)),
    });

    this.replay = new AiBacktest({
      journal: this.journal,
      arena: this.arena,
      gate: this.gate,
      analyst: this.analyst,
      instruments,
      rules,
      session: this.risk.session,
      clock,
      log: logger.scope("replay"),
      risk: config.risk,
      // Years of imported history would take minutes to rebuild into cases
      // at every start; the replay has a window of its own unless a date is set.
      notBefore: a.historyAfter ?? clock.now() - a.historyDays * 86_400_000,
      target: a.enabled ? a.historyCases : 0,
      modelUp: (model) => !this.isDown(model),
      onAnswer: (model, answered) => this.noteAnswer(model, answered),
    });

    for (const instrument of instruments.values()) {
      const market = instrument.symbol;
      const dataId = dataContract(instrument);
      this.symbols.set(instrument.symbol, {
        instrument,
        market,
        // A replay names no contract: its series stands under the symbol itself.
        dataKey: dataId ? (keyFromGatewayId(market, dataId) ?? dataId) : instrument.symbol,
        vehicle: deps.vehicles?.get(instrument.symbol) ?? null,
        features: new FeatureEngine(instrument.symbol, SIGNAL_TF),
        aggregator: new BarAggregator(SIGNAL_TF),
        snapshot: null,
        price: null,
        priceT: 0,
        lastSignal: new Map(),
        recent: [],
      });
    }

    this.trades.onTradeClosed((t) => this.queueReflection(t));
  }

  // =========================================================================
  // Lifecycle
  // =========================================================================

  async start(): Promise<void> {
    const { config, clock, broker, feed } = this.deps;
    this.startedAt = clock.now();
    this.log.info(
      `Starting in ${broker.mode.toUpperCase()} mode (${config.autonomy === "approve" ? "each trade needs approval" : "fully automatic"}), trading ${config.symbols.join(", ")}`
    );

    await this.connectBroker();
    await this.startBooks();
    await this.prepare();

    this.shadow.restore(clock.now());
    await this.trades.restore(this.deps.adoptTrade);
    this.refreshCalibration(true);

    const started = await feed.start({
      onBar: (symbol, bar) => this.enqueue(() => this.onBar(symbol, bar)),
      onPrice: (symbol, price, t) => this.onPrice(symbol, price, t),
    });
    this.feedOk = started.ok;
    if (!started.ok) this.log.error(`Market data did not start: ${started.error}`);

    this.registerJobs();
    this.started = true;

    if (!this.deps.awaitJobs) {
      this.timer = setInterval(() => void this.tick(), 2000);
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.started = false;
    await this.deps.feed.stop();
    await this.processing;
    await this.reflections;
    await this.comparisons;
    this.persistRisk();
    this.log.info("Engine stopped. Open positions keep their stops at the broker.");
  }

  /** Process feed events one at a time, in arrival order. */
  private enqueue(work: () => Promise<void>): Promise<void> {
    this.processing = this.processing.then(work).catch((e) => {
      this.log.error("Bar processing failed", { error: errorMessage(e) });
    });
    return this.processing;
  }

  /**
   * With real orders on a Practice account, every allowed Combine or Express
   * Funded account is traded beside it, for cleared strategies only.
   */
  private async startBooks(): Promise<void> {
    const { bookBroker, openDb, broker, config, clock, logger, instruments } = this.deps;
    if (broker.mode !== "live" || !bookBroker || !openDb || !this.deps.directory) return;
    if (this.risk.rules.type !== "practice") return;
    for (const a of this.desk.realMoneyAccounts()) {
      if (a.id === this.desk.selectedId) continue;
      const made = bookBroker(a.id);
      const book = new Book({
        config,
        clock,
        db: openDb(),
        broker: made.broker,
        directory: this.deps.directory,
        allowedAccounts: this.deps.allowedAccounts ?? config.topstep.allowedAccounts,
        accountId: a.id,
        instruments,
        tradables: this.tradables,
        logger,
        adoptTrade: made.adopt,
      });
      await book.start();
      this.books.push(book);
    }
  }

  /** Connect to the account in use, going back to the one last selected. */
  private async connectBroker(): Promise<void> {
    if (this.desk.selectedId === null) await this.desk.start();
    else await this.desk.reconnect();
    this.brokerOk = this.desk.ready;
    this.brokerDetail = this.desk.detail;
  }

  /**
   * Load what the engine needs before it can do anything: the strategies and
   * the price history. Does not start the feed or place anything.
   */
  async prepare(): Promise<void> {
    // Seeds added since the database was made join it; the rest are left as
    // they are, whatever the lab has made of them since.
    // The bundled examples join only when asked for (EXAMPLE_STRATEGIES).
    const known = new Set(this.journal.listStrategies().map((s) => s.id));
    const examples = this.deps.config.exampleStrategies ? seedStrategies() : [];
    const added = examples.filter((spec) => !known.has(spec.id));
    for (const spec of added) {
      this.journal.upsertStrategy({ spec, status: "shadow", origin: "seed" });
    }
    if (added.length > 0) {
      this.log.info(
        known.size === 0
          ? "Loaded the seed strategies into shadow testing"
          : `Added ${added.length} new seed strategies to shadow testing: ${added.map((s) => s.name).join(", ")}`
      );
    }
    await this.backfill();
  }

  /** Bring each market's record up to now and warm up the feature engines. */
  private async backfill(): Promise<void> {
    const { clock, config } = this.deps;
    const now = clock.now();
    // A market nothing is known about is built from what the gateway serves,
    // about two months; years come from the import. The lab's window (0 for
    // everything stored) is a different question from how far to ask here.
    const days = config.lab.historyDays > 0 ? Math.min(config.lab.historyDays, GATEWAY_HISTORY_DAYS) : GATEWAY_HISTORY_DAYS;
    const from = now - days * 86_400_000;
    const filled = new Set<string>();

    for (const state of this.symbols.values()) {
      const { instrument, market, dataKey } = state;
      const symbol = instrument.symbol;
      // Two instruments on one market share its record.
      if (!filled.has(market)) {
        filled.add(market);
        await this.fillMarket(state, from, now);
      }

      const warmup = this.journal.lastSeries(market, SIGNAL_TF, 600, instrument.tickSize);
      for (const bar of warmup) {
        if (bar.t + SIGNAL_MS > now) break;
        state.snapshot = state.features.update(bar) ?? state.snapshot;
        state.recent.push(bar);
      }
      state.recent = state.recent.slice(-24);
      const last = warmup[warmup.length - 1];
      if (last) {
        state.price = last.c;
        state.priceT = last.t + SIGNAL_MS;
      }
      this.log.info(
        `${symbol}: ${warmup.length} bars of history loaded${market !== symbol ? ` (reading ${market}, ${dataKey})` : ""}`
      );
    }
  }

  /**
   * A market nothing is known about is built from whatever the gateway
   * serves, joined at its rolls. A known market gets the bars since its last
   * one; a contract new since the last run is joined to the one before it.
   * Years of history come from the import (bun run import-history), which
   * this then keeps current.
   */
  private async fillMarket(state: SymbolState, from: number, now: number): Promise<void> {
    const { feed } = this.deps;
    const { instrument, market, dataKey } = state;
    const symbol = instrument.symbol;
    const tick = instrument.tickSize;
    const DAY = 86_400_000;
    const toKey = (id: string) => keyFromGatewayId(market, id) ?? id;
    const day = (t: number) => new Date(t).toISOString().slice(0, 10);

    if (instrument.root !== market && instrument.dataContractId && instrument.dataContractId === instrument.contractId) {
      this.log.warn(`${market}: the gateway has no ${market} contract, so ${instrument.root}'s own prices stand for it`);
    }

    const known = this.journal.currentContract(market);
    if (known === null) {
      const res = await feed.history(symbol, SIGNAL_TF, from, now);
      if (!res.ok) {
        this.log.warn(`No history for ${symbol}: ${res.error}`);
      } else {
        const contracts = res.value.map((c) => ({ contractId: toKey(c.contractId), bars: c.bars }));
        const rec = recordHistory(this.journal, market, tick, SIGNAL_TF, contracts);
        this.log.info(
          `${market}: ${rec.bars} bars of history from ${contracts.length} contract${contracts.length === 1 ? "" : "s"}, ${rec.rolls} roll${rec.rolls === 1 ? "" : "s"}` +
            (rec.from !== null ? `, back to ${day(rec.from)}` : "")
        );
      }
    } else {
      // The bars since the last one stored for the contract in use, or, for a
      // contract new since the last run, its last few days.
      const last = this.journal.lastBarTime(dataKey, SIGNAL_TF);
      const start =
        last !== null
          ? last - SIGNAL_MS
          : Math.min(this.journal.seriesLastTime(market, SIGNAL_TF) ?? now, now - 5 * DAY);
      const res = await feed.history(symbol, SIGNAL_TF, start, now);
      if (!res.ok) this.log.warn(`No history for ${symbol}: ${res.error}`);
      else for (const c of res.value) this.journal.upsertBars(toKey(c.contractId), SIGNAL_TF, c.bars);

      if (known !== dataKey) {
        // The old contract's last days too, so the two can be compared where they overlapped.
        const dataId = dataContract(instrument);
        const oldId = dataId ? previousContracts(dataId, 12).find((id) => toKey(id) === known) : undefined;
        const have = res.ok && res.value.some((c) => toKey(c.contractId) === known);
        if (oldId && !have) {
          const old = await feed.contractHistory(oldId, SIGNAL_TF, now - 5 * DAY, now);
          if (old.ok) this.journal.upsertBars(known, SIGNAL_TF, old.value);
        }
        const roll = ensureCurrentContract(this.journal, market, dataKey, tick, now);
        if (roll.offset === null) {
          this.log.warn(
            `${market}: now read from ${dataKey}; it and ${known} never traded at the same time, so the series has a step here. Re-import the missing weeks to mend it.`
          );
        } else {
          this.log.info(`${market}: rolled from ${known} to ${dataKey} (${roll.offset >= 0 ? "+" : ""}${roll.offset})`);
        }
      }
    }

    // One-minute bars: the gap since the last stored, or the last day.
    const last1 = this.journal.lastBarTime(dataKey, "1m");
    const res1 = await feed.history(symbol, "1m", last1 !== null ? last1 - 60_000 : now - DAY, now, false);
    if (res1.ok) for (const c of res1.value) this.journal.upsertBars(toKey(c.contractId), "1m", c.bars);
  }

  // =========================================================================
  // Market data
  // =========================================================================

  private onPrice(symbol: string, price: number, t: number): void {
    const state = this.symbols.get(symbol);
    if (!state) return;
    state.price = price;
    state.priceT = t;
    // Every size of the market trades the same prices, and the broker may hold either.
    this.deps.broker.onPrice(state.instrument.root, price, t);
    if (state.vehicle) this.deps.broker.onPrice(state.vehicle.root, price, t);
    for (const b of this.books) {
      b.onPrice(state.instrument.root, price, t);
      if (state.vehicle) b.onPrice(state.vehicle.root, price, t);
    }
  }

  private async onBar(symbol: string, bar: Bar): Promise<void> {
    const state = this.symbols.get(symbol);
    if (!state) return;
    this.feedOk = true;

    this.journal.upsertBars(state.dataKey, "1m", [bar]);
    this.deps.broker.onBar(state.instrument.root, bar, TIMEFRAME_MS["1m"]);
    if (state.vehicle) this.deps.broker.onBar(state.vehicle.root, bar, TIMEFRAME_MS["1m"]);
    for (const b of this.books) {
      b.onBar(state.instrument.root, bar, TIMEFRAME_MS["1m"]);
      if (state.vehicle) b.onBar(state.vehicle.root, bar, TIMEFRAME_MS["1m"]);
    }
    state.price = bar.c;
    state.priceT = bar.t + TIMEFRAME_MS["1m"];

    await this.afterPrices();

    for (const signalBar of state.aggregator.push(bar)) {
      await this.onSignalBar(state, signalBar);
    }

    if (this.deps.awaitJobs) await this.tick();
  }

  /** Settle anything the latest prices closed, and act on risk conditions. */
  private async afterPrices(): Promise<void> {
    const now = this.deps.clock.now();
    await this.trades.syncExits();
    this.risk.setUnrealized(this.trades.unrealized());

    for (const action of this.risk.monitor(now, this.trades.openTrades().length > 0)) {
      if (action.type === "flatten_all") {
        const reason = /hard close|closed/i.test(action.reason) ? "flatten" : "risk_halt";
        const failed = await this.trades.flattenAll(reason, action.reason);
        if (failed.length > 0) {
          this.log.error(
            `COULD NOT FLATTEN ${failed.join(", ")}. Close manually in TopstepX.`,
            { reason: action.reason }
          );
        }
        this.risk.setUnrealized(this.trades.unrealized());
      } else {
        this.risk.halt(action.reason, action.untilNextDay);
        this.log.warn(`Trading halted: ${action.reason}`);
      }
    }
    await this.standAside();
    this.persistRisk();
    for (const b of this.books) {
      await b.afterPrices((g) => this.newsFor(g), (sym) => this.symbols.get(sym)?.price ?? null);
    }
  }

  /**
   * Close positions that Topstep's rules say should not be held as things
   * stand: too large for a release that is minutes away, or too near an
   * exchange price limit.
   */
  private async standAside(): Promise<void> {
    const open = this.trades.openTrades();
    if (open.length === 0) return;
    const { instruments } = this.deps;

    const exposures = this.trades.exposures(this.positions);
    for (const r of this.risk.newsReductions(exposures, this.tradables, (g) => this.newsFor(g))) {
      await this.closeFor(r.symbol, "news_risk", r.reason);
    }
    for (const t of this.trades.openTrades()) {
      const state = this.symbols.get(t.symbol);
      if (!state) continue;
      // A market with shorter hours than the account's is flat before its own close.
      const closing = this.risk.marketClosing(this.deps.clock.now(), state.instrument);
      if (closing) {
        await this.closeFor(t.symbol, "flatten", closing);
        continue;
      }
      const limit = this.desk.priceLimit(state.instrument, state.price);
      if (limit && !limit.ok) await this.closeFor(t.symbol, "price_limit", limit.detail);
    }
  }

  private async closeFor(symbol: string, reason: ExitReason, why: string): Promise<void> {
    this.log.warn(`Closing ${symbol}: ${why}`);
    const res = await this.trades.close(symbol, reason);
    if (!res.ok) {
      this.log.error(`COULD NOT CLOSE ${symbol}. Close it by hand in TopstepX.`, {
        reason: why,
        error: res.error,
      });
    }
    this.risk.setUnrealized(this.trades.unrealized());
  }

  private async onSignalBar(state: SymbolState, bar: Bar): Promise<void> {
    const { clock, config } = this.deps;
    const symbol = state.instrument.symbol;

    this.journal.upsertBars(state.dataKey, SIGNAL_TF, [bar]);
    const snap = state.features.update(bar);
    state.snapshot = snap ?? state.snapshot;
    state.recent.push(bar);
    if (state.recent.length > 24) state.recent.shift();

    // Grade every tracked opportunity against this bar.
    const atr = snap?.f.atr ?? 0;
    for (const r of this.shadow.onBar(symbol, bar, SIGNAL_MS, atr)) {
      // A traded candidate is scored from its real fill, not its hypothetical.
      if (!r.wasTraded) {
        this.bandit.update(r.strategyId, r.regime, r.session, r.r, 0.5);
      }
      // Every model that answered about this opportunity is graded on the
      // same hypothetical outcome, so that they are compared like for like.
      this.arena.grade("entry", "live", r.candidateId, r.r);
      this.arena.grade("review", "live", r.candidateId, r.r);
    }

    await this.trades.onSignalBar(symbol, bar, snap?.f ?? null);
    for (const b of this.books) await b.onSignalBar(symbol, bar, snap?.f ?? null);
    await this.afterPrices();
    await this.reviewPositions(state);

    if (!snap) return;
    const now = clock.now();
    // Each market by its own hours: the grains and livestock stop early.
    const session = sessionFor(this.risk.session, state.instrument.hours);
    if (!isTradableTime(now, session)) return;
    if (minutesToHardClose(now, session) <= config.risk.noEntryMinutesBeforeClose) return;

    const realMoney = this.realMoney;
    const paperAll = !realMoney && config.pipeline.paperTradesShadow;
    if (realMoney || this.books.length > 0) this.refreshProduction();
    for (const record of this.journal.listStrategies(["live", "shadow"])) {
      const built = buildCandidate(record.spec, snap, state.instrument);
      if (!built.candidate) continue;

      const last = state.lastSignal.get(record.id) ?? -Infinity;
      if (snap.t - last < record.spec.cooldownBars * SIGNAL_MS) continue;
      state.lastSignal.set(record.id, snap.t);

      // Real money only for what clears the bar; promotion alone is not enough.
      const tradable = realMoney ? this.production.cleared.has(record.id) : record.status === "live" || paperAll;
      try {
        await this.process(built.candidate, record, tradable, state);
      } catch (e) {
        this.log.error(`Pipeline failed for ${record.name} on ${symbol}`, {
          error: errorMessage(e),
        });
      }
    }
  }

  // =========================================================================
  // Pipeline
  // =========================================================================

  private async exposures(force = false): Promise<OpenExposure[]> {
    const now = this.deps.clock.now();
    if (force || now - this.positionsAt > 5000 || this.deps.awaitJobs) {
      const res = await this.deps.broker.positions();
      if (res.ok) {
        this.positions = res.value;
        this.positionsAt = now;
        this.brokerOk = true;
      } else {
        this.brokerOk = false;
        this.brokerDetail = res.error;
      }
    }
    return this.trades.exposures(this.positions);
  }

  private newsFor(group: InstrumentSpec["group"], now = this.deps.clock.now()): NewsWindow {
    const { config } = this.deps;
    return this.news.newsWindow(now, group, {
      blackoutBeforeMin: config.risk.newsBlackoutBeforeMin,
      blackoutAfterMin: config.risk.newsBlackoutAfterMin,
      sizeCapWindowMin: config.compliance.newsSizeCapWindowMin,
    });
  }

  /**
   * What the risk engine needs to judge a trade. `final` is the check made
   * just before an order: it reads the account afresh, and looks at the
   * user's other accounts, which costs a request each.
   */
  private async entryContext(
    c: { symbol: string; side: Side },
    instrument: InstrumentSpec,
    sizeFactor: number,
    final = false
  ): Promise<EntryContext> {
    const { clock, broker } = this.deps;
    const now = clock.now();
    const price = this.symbols.get(instrument.symbol)?.price ?? null;
    return {
      now,
      mode: broker.mode,
      exposures: await this.exposures(final),
      news: this.newsFor(instrument.group, now),
      vpnActive: this.vpn.active,
      sizeFactor,
      account: { ok: this.desk.ready, detail: this.desk.detail },
      priceLimit: this.desk.priceLimit(instrument, price),
      hedge: final ? await this.desk.hedgeCheck(instrument.root, c.side) : undefined,
      vehicle: this.symbols.get(instrument.symbol)?.vehicle ?? undefined,
    };
  }

  /**
   * Judge every promoted strategy against the bar for real orders, at most
   * every five minutes. The history test it reads is refreshed by the lab
   * once a day; live outcomes arrive as setups play out.
   */
  refreshProduction(force = false): ProductionVerdict[] {
    const now = this.deps.clock.now();
    if (!force && now - this.production.at < 5 * 60_000) return this.production.verdicts;
    const ctx = {
      lab: this.lab.criteria,
      production: DEFAULT_PRODUCTION,
      experiments: this.journal.experimentCount(),
      minAvgHoldBars: this.deps.config.compliance.minAvgHoldBars,
      now,
    };
    const verdicts = this.journal
      .listStrategies(["live"])
      .map((r) => judgeProduction(r, this.journal.forwardDays(r.id), ctx));
    const cleared = new Set(verdicts.filter((v) => v.cleared).map((v) => v.id));
    for (const v of verdicts) {
      const was = this.production.cleared.has(v.id);
      if (v.cleared && !was) this.log.info(`${v.name} is cleared for real orders: ${v.reason}`);
      if (!v.cleared && was) this.log.warn(`${v.name} is no longer cleared for real orders: ${v.reason}`);
    }
    for (const id of this.production.cleared) {
      if (!verdicts.some((v) => v.id === id)) this.log.warn(`${id} is no longer cleared for real orders: it was demoted or retired`);
    }
    this.production = { at: now, verdicts, cleared };
    return verdicts;
  }

  /**
   * Orders go to Topstep and the account holds real money: live mode on
   * anything but a Practice account. A Practice account holds none, so in
   * live mode it takes everything paper would, as real orders, which tests
   * the order path on every trade. Until an account is selected the rules
   * are the default Combine's, so this holds.
   */
  get realMoney(): boolean {
    return this.deps.broker.mode === "live" && this.risk.rules.type !== "practice";
  }

  /** Why a strategy's setups are not traded, when the reason is the bar for real money. */
  private untradableReason(record: StrategyRecord): string | null {
    if (!this.realMoney || record.status !== "live") return null;
    const v = this.production.verdicts.find((x) => x.id === record.id);
    return `Not cleared for real orders${v ? `: ${v.reason}` : ""}`;
  }

  private trackRecord(c: Candidate): TrackRecord {
    const fwd = this.journal.shadowStats(c.strategyId, 200);
    const here = this.bandit.posterior(c.strategyId, c.regime, c.session);
    return {
      samples: fwd.n,
      winRate: fwd.n > 0 ? fwd.wins / fwd.n : null,
      avgR: fwd.n > 0 ? fwd.sumR / fwd.n : null,
      probPositiveHere: this.bandit.probPositive(c.strategyId, c.regime, c.session),
      observationsHere: here.n,
    };
  }

  /** Refit calibration from graded opportunities, at most every ten minutes. */
  private refreshCalibration(force = false): void {
    const now = this.deps.clock.now();
    if (!force && now - this.calibrationAt < 10 * 60_000) return;
    this.calibrationAt = now;

    const min = this.deps.config.pipeline.calibrationMinSamples;
    const live: LabeledPoint[] = this.journal
      .labeledCandidates({ requireJev: true, limit: 2000 })
      .filter((c) => c.jevP !== null && c.outcomeR !== null)
      .map((c) => ({
        p: c.jevP as number,
        win: (c.outcomeR as number) > 0,
        r: c.outcomeR as number,
      }));

    // Until live results can carry it, the classifier's record on replayed
    // history stands in. Live results take over as soon as there are enough.
    const history = live.length >= min ? [] : this.replay.labeledPoints();
    this.calibrationSource =
      live.length >= min || history.length < min ? "live" : "history";
    this.calibration = fitCalibration(
      this.calibrationSource === "live" ? live : history,
      min
    );
  }

  private async process(
    c: Candidate,
    record: StrategyRecord,
    tradable: boolean,
    state: SymbolState
  ): Promise<void> {
    const { config, ai, clock, broker } = this.deps;
    const instrument = state.instrument;

    const id = this.journal.insertCandidate(c, {
      stage: "scout",
      action: "shadow",
      reason: "Found by the scout",
    });
    const row = this.journal.getCandidate(id);
    if (row) this.shadow.track(row);

    const stop = (
      stage: "scout" | "jev" | "llm" | "risk" | "approval",
      reason: string,
      action: "skipped" | "shadow" = tradable ? "skipped" : "shadow",
      risk?: RiskDecision
    ) =>
      this.journal.updateCandidate(id, {
        stage,
        action,
        reason,
        ...(risk ? { riskCheck: risk.failedCheck, qtyWanted: risk.wantedQty, qtyAllowed: risk.qty } : {}),
      });

    // Risk is checked first because it is free. There is no point paying the
    // LLM to analyze a trade the risk engine would refuse anyway.
    const pre = this.risk.checkEntry(c, instrument, await this.entryContext(c, instrument, 1));

    // The classifier is cheap enough to score opportunities that cannot be
    // traded, which is how it gets graded on far more than the trades taken.
    const scoreAnyway = config.pipeline.classifyShadow;
    if (!tradable && !scoreAnyway) {
      stop("scout", this.untradableReason(record) ?? "Strategy is in shadow testing");
      return;
    }
    if (tradable && !pre.allowed && !scoreAnyway) {
      stop("risk", pre.reason, undefined, pre);
      return;
    }

    const classifierStatus = (this.deps.classifier ?? ai).status();
    if (!classifierStatus.available) {
      stop("scout", `Classifier unavailable: ${classifierStatus.reason}`);
      return;
    }

    // ---- Jev -------------------------------------------------------------
    this.refreshCalibration();
    const lessons = this.lessons.relevant(
      [c.strategyId, c.symbol, c.regime, c.session],
      4
    );
    const history = this.journal.labeledCandidates({
      strategyId: c.strategyId,
      limit: 300,
    });
    const gateInput: GateInput = {
      candidate: c,
      instrument,
      strategyDescription: record.spec.description,
      track: this.trackRecord(c),
      similar: findSimilar(c.features, history, c.t),
      lessons: lessons.map((l) => l.text),
      news: this.news.context(clock.now(), instrument.group),
      calibration: this.calibration,
    };

    const gate = await this.gate.evaluate(gateInput);
    if (!gate.ok) {
      stop("scout", gate.reason);
      return;
    }
    this.journal.updateCandidate(id, {
      jev: gate.answers,
      jevP: gate.pRaw,
      jevQuality: gate.quality,
      pCal: gate.pWin,
      expectedR: Number(gate.expectedR.toFixed(3)),
      gatePass: gate.pass,
      stage: "jev",
    });

    if (!gate.pass) {
      stop("jev", gate.reason);
      return;
    }

    // The classifier has scored it, so it is graded on the outcome either
    // way. Writing the decision, and comparing models on it, needs the
    // models' budget, which may be spent when the classifier's is not.
    const models = ai.status();
    if (!models.available) {
      stop("jev", `Passed the classifier; AI unavailable: ${models.reason}`);
      return;
    }

    // The question for the analyst, written out once and kept, so that every
    // model can be asked exactly the same thing, now or later.
    const account = this.risk.snapshot(clock.now());
    const prompt = entryPrompt({
      ...gateInput,
      gate,
      account: {
        accountType: account.accountType,
        dayPnl: account.dayPnl,
        cushion: account.cushion,
        maxLossLimit: account.maxLossLimit,
        tradesToday: account.tradesToday,
        maxTradesPerDay: account.maxTradesPerDay,
        minutesToHardClose: account.minutesToHardClose,
        openPositions: this.trades
          .openTrades()
          .map((t) => `${t.side} ${t.qty} ${t.symbol}`),
      },
      recentBars: state.recent.slice(-12).map((b) => ({
        time: ctTimeString(b.t),
        o: b.o,
        h: b.h,
        l: b.l,
        c: b.c,
        v: b.v,
      })),
      briefing: this.briefing?.summary ?? null,
    });
    this.journal.updateCandidate(id, { context: prompt });

    // An opportunity that cannot be traded is still put to the models. Its
    // outcome will be known either way, and that is what they are graded on.
    const untradable = async (
      stage: "jev" | "risk",
      reason: string,
      action?: "shadow",
      risk?: RiskDecision
    ) => {
      stop(stage, reason, action, risk);
      await this.compareModels(id, prompt, c.plan, null);
    };

    if (!tradable) {
      const why = this.untradableReason(record);
      await untradable(
        "jev",
        why
          ? `Passed the classifier. ${why}, so the outcome is tracked without trading.`
          : "Passed the classifier. This strategy is still in shadow testing, so the outcome is tracked without trading.",
        "shadow"
      );
      return;
    }
    // With real money, do not act on a setup with a losing record here.
    const here = this.bandit.posterior(c.strategyId, c.regime, c.session);
    const probHere = this.bandit.probPositive(c.strategyId, c.regime, c.session);
    const losingHere = here.n >= 10 && probHere < 0.35;
    // A cleared strategy's setup also goes to the real-money accounts, whose
    // limits are their own: the Practice account turning it away is no
    // reason for them not to see it.
    const forBooks = this.books.length > 0 && this.production.cleared.has(record.id) && !losingHere;
    const practiceBlocked = pre.allowed ? null : pre;

    if (practiceBlocked && !forBooks) {
      await untradable("risk", practiceBlocked.reason, undefined, practiceBlocked);
      return;
    }
    if (this.realMoney && losingHere) {
      await untradable(
        "jev",
        `This setup has a losing record in ${c.regime} conditions during ${c.session} (${Math.round(probHere * 100)}% chance it is profitable)`
      );
      return;
    }

    // ---- LLM -------------------------------------------------------------
    const decision = await this.askChampion(id, prompt, c.plan);
    await this.compareModels(id, prompt, c.plan, decision.ok ? decision.value.model : null);

    if (!decision.ok) {
      stop("jev", `Analyst unavailable: ${decision.error}`);
      return;
    }
    const d: EntryDecision = decision.value;
    this.journal.updateCandidate(id, {
      llm: { risks: d.risks, invalidation: d.invalidation, model: d.model, sizeFactor: d.sizeFactor },
      llmDecision: d.decision,
      llmConfidence: d.confidence,
      thesis: d.thesis,
      stage: "llm",
    });

    if (d.decision === "skip") {
      stop("llm", d.thesis);
      return;
    }
    if (d.confidence < config.pipeline.llmMinConfidence) {
      stop(
        "llm",
        `Analyst confidence ${Math.round(d.confidence * 100)}% is below the ${Math.round(config.pipeline.llmMinConfidence * 100)}% minimum`
      );
      return;
    }

    // ---- Final risk check, after the seconds spent on analysis ------------
    const sizeFactor = Math.min(
      d.sizeFactor,
      this.bandit.sizeFactor(c.strategyId, c.regime, c.session)
    );

    // ---- Real money, for a cleared strategy -------------------------------
    if (forBooks) {
      const drifted = this.drift(c, state);
      if (drifted === null || drifted <= config.pipeline.maxPriceDriftR) {
        await this.enterBooks(id, c, instrument, state, d, sizeFactor, lessons.map((l) => l.id));
      } else {
        this.log.info(`Real money: ${c.strategyName} on ${c.symbol} not sent; price moved ${drifted.toFixed(2)}R during analysis`);
      }
    }
    if (practiceBlocked) {
      stop("risk", practiceBlocked.reason, undefined, practiceBlocked);
      return;
    }
    // The user's accounts never hold opposite positions: the Practice
    // account stays out of a market a real-money account holds the other way.
    const facing = this.books.find((b) => {
      const side = b.sideIn(c.symbol);
      return side !== null && side !== c.side;
    });
    if (facing) {
      stop("risk", `${facing.name} holds the opposite side of ${c.symbol} with real money`);
      return;
    }

    const final = this.risk.checkEntry(
      c,
      instrument,
      await this.entryContext(c, instrument, sizeFactor, true)
    );
    if (!final.allowed) {
      stop("risk", final.reason, undefined, final);
      return;
    }

    const drift = this.drift(c, state);
    if (drift !== null && drift > config.pipeline.maxPriceDriftR) {
      stop(
        "risk",
        `Price moved ${drift.toFixed(2)}R from the signal while it was being analyzed`
      );
      return;
    }

    const lessonIds = lessons.map((l) => l.id);
    if (config.autonomy === "approve") {
      this.approvals.set(id, {
        candidateId: id,
        candidate: c,
        qty: final.qty,
        vehicle: final.vehicle,
        riskUsd: final.riskUsd,
        thesis: d.thesis,
        plan: d.plan,
        lessonsUsed: lessonIds,
        confidence: d.confidence,
        createdAt: clock.now(),
        expiresAt: clock.now() + config.compliance.approvalTimeoutSec * 1000,
      });
      this.journal.updateCandidate(id, {
        stage: "approval",
        action: "pending",
        reason: "Waiting for your approval",
      });
      this.log.info(`Approval needed: ${c.side} ${final.qty} ${c.symbol} (${c.strategyName})`);
      return;
    }

    await this.execute(id, c, final, d.thesis, d.plan, lessonIds);
  }

  /**
   * Put the question to the model currently trusted with it. If that model
   * does not answer, the best-measured alternative is asked instead.
   */
  private async askChampion(
    candidateId: number,
    prompt: string,
    plan: ManagementPlan
  ): Promise<Result<EntryDecision>> {
    const champion = this.arena.champion("entry");
    let res: Result<EntryDecision> = this.isDown(champion)
      ? err(`${champion} is not answering`)
      : await this.analyst.decideEntryFromPrompt(prompt, plan, champion);
    if (!this.isDown(champion)) this.noteAnswer(champion, res.ok);

    if (!res.ok && this.deps.ai.status().available) {
      const backup = this.arena.runnerUp("entry", this.downModels());
      if (backup) {
        this.log.debug(`${champion} did not answer (${res.error}). Asking ${backup}.`);
        res = await this.analyst.decideEntryFromPrompt(prompt, plan, backup);
        this.noteAnswer(backup, res.ok);
      }
    }
    if (res.ok) {
      this.arena.record({
        role: "entry",
        model: res.value.model,
        caseKind: "live",
        caseId: candidateId,
        t: this.deps.clock.now(),
        decision: res.value.decision,
        confidence: res.value.confidence,
        detail: res.value.thesis,
        costUsd: res.value.costUsd,
        latencyMs: res.value.latencyMs,
        acted: true,
      });
    }
    return res;
  }

  /**
   * A model that fails three times running is left alone for half an hour,
   * rather than being asked, and failing, before every decision. Each time
   * it is tried again and fails, the wait doubles, up to a day. A model that
   * is gone for good ends up being checked once a day.
   */
  private noteAnswer(model: string, answered: boolean): void {
    if (answered) {
      this.failures.delete(model);
      return;
    }
    // A failure while the whole service is unavailable says nothing about the model.
    if (!this.deps.ai.status().available) return;
    const f = this.failures.get(model) ?? { count: 0, until: 0, strikes: 0 };
    f.count++;
    // After a wait, one failure is enough to know it is still down.
    if (f.count >= 3 || f.strikes > 0) {
      const minutes = Math.min(30 * 2 ** f.strikes, 24 * 60);
      f.until = this.deps.clock.now() + minutes * 60_000;
      f.count = 0;
      if (f.strikes === 0) {
        this.log.warn(`${model} has stopped answering and is being left out for now.`);
      }
      f.strikes++;
    }
    this.failures.set(model, f);
  }

  private isDown(model: string): boolean {
    return (this.failures.get(model)?.until ?? 0) > this.deps.clock.now();
  }

  private downModels(): string[] {
    return [...this.failures.keys()].filter((m) => this.isDown(m));
  }

  /** Whether there is budget left for questions whose answers are not acted on. */
  private canCompare(): boolean {
    const status = this.deps.ai.status();
    return (
      this.deps.config.arena.enabled &&
      status.available &&
      status.spentToday < this.deps.config.arena.budgetShare * status.dailyBudgetUsd
    );
  }

  /**
   * Ask the other models the same question, in the background. Their answers
   * are recorded and graded but never acted on.
   */
  private compareModels(
    candidateId: number,
    prompt: string,
    plan: ManagementPlan,
    alreadyAsked: string | null
  ): Promise<void> {
    if (!this.deps.config.arena.enabled) return Promise.resolve();
    const models = this.arena
      .models("entry")
      .filter((m) => m !== alreadyAsked && this.arena.shouldAsk("entry", m, this.rng));
    if (models.length === 0) return Promise.resolve();

    this.comparisons = this.comparisons
      .then(async () => {
        for (const model of models) {
          if (!this.canCompare()) return;
          if (this.isDown(model)) continue;
          if (this.arena.has("entry", model, "live", candidateId)) continue;
          const res = await this.analyst.decideEntryFromPrompt(
            prompt,
            plan,
            model,
            "entry-compare"
          );
          this.noteAnswer(model, res.ok);
          if (!res.ok) continue;

          // A slow answer can arrive after the outcome is already known.
          const row = this.journal.getCandidate(candidateId);
          const known =
            row && row.outcomeR !== null && row.outcome !== "expired" ? row.outcomeR : null;
          this.arena.record({
            role: "entry",
            model,
            caseKind: "live",
            caseId: candidateId,
            t: this.deps.clock.now(),
            decision: res.value.decision,
            confidence: res.value.confidence,
            detail: res.value.thesis,
            costUsd: res.value.costUsd,
            latencyMs: res.value.latencyMs,
            acted: false,
            outcomeR: known,
          });
        }
      })
      .catch((e) => this.log.warn("Model comparison failed", { error: errorMessage(e) }));

    // A replay waits, so that its results do not depend on timing.
    return this.deps.awaitJobs ? this.comparisons : Promise.resolve();
  }

  /**
   * Put stored questions to models that have not answered them yet. This is
   * how a model added later is measured on everything that came before it.
   */
  private async backfillComparisons(limit: number): Promise<number> {
    if (!this.canCompare()) return 0;
    const since = this.deps.clock.now() - 45 * 86_400_000;
    const rows = this.journal.db
      .query<{ id: number; context: string; plan: string | null }, [number]>(
        `SELECT id, context, plan FROM candidates
         WHERE gate_pass = 1 AND context IS NOT NULL AND t >= ?
           AND (outcome IS NULL OR outcome != 'expired')
         ORDER BY t DESC LIMIT 400`
      )
      .all(since);

    let asked = 0;
    for (const row of rows) {
      if (asked >= limit) break;
      const missing = this.arena
        .models("entry")
        .filter((m) => !this.isDown(m) && !this.arena.has("entry", m, "live", row.id));
      if (missing.length === 0) continue;

      let plan: ManagementPlan = {};
      try {
        plan = row.plan ? (JSON.parse(row.plan) as ManagementPlan) : {};
      } catch {
        // an unreadable plan only affects management, which is not graded
      }
      asked += missing.length;
      void this.compareModels(row.id, row.context, plan, null);
      await this.comparisons;
    }
    return asked;
  }

  /** How far price has moved from the signal, in R, against a good fill. */
  private drift(c: Candidate, state: SymbolState): number | null {
    if (state.price === null) return null;
    const risk = Math.abs(c.entry - c.stop);
    return risk > 0 ? Math.abs(state.price - c.entry) / risk : null;
  }

  private async execute(
    candidateId: number,
    c: Candidate,
    decision: RiskDecision,
    thesis: string,
    plan: ManagementPlan,
    lessonsUsed: number[]
  ): Promise<Result<TradeRow>> {
    const res = await this.trades.open({
      candidate: { ...c, plan },
      candidateId,
      qty: decision.qty,
      vehicle: decision.vehicle,
      thesis,
      plan,
      lessonsUsed,
    });
    if (!res.ok) {
      this.journal.updateCandidate(candidateId, {
        stage: "risk",
        action: "skipped",
        reason: `Order failed: ${res.error}`,
      });
      this.log.warn(`Order failed for ${c.symbol}: ${res.error}`);
      return res;
    }

    this.shadow.markTraded(candidateId);
    this.journal.updateCandidate(candidateId, {
      stage: "executed",
      action: "traded",
      reason: thesis,
      tradeId: res.value.id,
      qtyWanted: decision.wantedQty,
      qtyAllowed: decision.qty,
    });
    this.positionsAt = 0;
    this.persistRisk();
    return res;
  }

  /**
   * Send a cleared strategy's setup to each real-money account, sized and
   * checked by that account's own risk engine. Where the Practice account
   * holds the opposite side, its position gives way first: the user's
   * accounts never hold opposite positions.
   */
  private async enterBooks(
    candidateId: number,
    c: Candidate,
    instrument: InstrumentSpec,
    state: SymbolState,
    d: EntryDecision,
    sizeFactor: number,
    lessonsUsed: number[]
  ): Promise<void> {
    const now = this.deps.clock.now();
    for (const b of this.books) {
      const ctx = await b.context(
        { now, news: this.newsFor(instrument.group, now), vpnActive: this.vpn.active, sizeFactor, vehicle: state.vehicle ?? undefined },
        instrument,
        state.price
      );
      const decision = b.check(c, instrument, ctx);
      if (!decision.allowed) {
        this.log.info(`Real money: ${c.strategyName} on ${c.symbol} not sent to ${b.name}: ${decision.reason}`);
        continue;
      }
      const practiceSide = this.trades.openTrades().find((t) => t.symbol === c.symbol)?.side;
      if (practiceSide && practiceSide !== c.side) {
        await this.closeFor(c.symbol, "hedge_guard", `making way for a real-money ${c.side} on ${b.name}`);
        if (this.trades.has(c.symbol)) {
          this.log.error(`Real money: ${c.side} ${c.symbol} not sent to ${b.name}; the Practice account's opposite position did not close`);
          continue;
        }
      }
      const res = await b.open({
        candidate: { ...c, plan: d.plan },
        candidateId,
        qty: decision.qty,
        vehicle: decision.vehicle,
        thesis: d.thesis,
        plan: d.plan,
        lessonsUsed,
      });
      if (res.ok) this.log.info(`Real money: ${c.side} ${decision.qty} ${decision.vehicle ?? c.symbol} on ${b.name} for ${c.strategyName}`);
      else this.log.warn(`Real money: order on ${b.name} failed for ${c.symbol}: ${res.error}`);
    }
  }

  // =========================================================================
  // Open positions
  // =========================================================================

  private async reviewPositions(state: SymbolState): Promise<void> {
    const { config, ai } = this.deps;
    const symbol = state.instrument.symbol;
    const due = this.trades
      .dueForReview(config.pipeline.reviewEveryBars)
      .find((t) => t.symbol === symbol);
    if (!due || !state.snapshot || state.price === null) return;
    this.trades.markReviewed(symbol);
    if (!ai.status().available) return;

    const openR = this.trades.openR(symbol);
    if (openR === null) return;

    const input = {
      trade: due,
      instrument: state.instrument,
      price: state.price,
      openR,
      barsHeld: this.trades.barsHeld(symbol),
      features: state.snapshot.f,
      news: this.news.context(this.deps.clock.now(), state.instrument.group),
    };

    // The classifier looks first. An LLM is asked only when it has doubts.
    const screen = await this.analyst.screenPosition(input);
    if (!screen.ok) {
      this.log.debug(`Position review unavailable for ${symbol}`, { error: screen.error });
      return;
    }
    if (screen.value.intact >= REVIEW_ESCALATE_BELOW) return;

    const prompt = reviewPrompt(input, screen.value.intact);
    const champion = this.arena.champion("review");
    const res = await this.analyst.decideReview(prompt, champion);
    const caseId = due.candidateId;
    const seq = input.barsHeld;

    if (caseId !== null) {
      if (res.ok) {
        this.arena.record({
          role: "review",
          model: champion,
          caseKind: "live",
          caseId,
          seq,
          t: this.deps.clock.now(),
          decision: res.value.action,
          detail: res.value.reason,
          baselineR: openR,
          costUsd: res.value.costUsd,
          latencyMs: res.value.latencyMs,
          acted: true,
        });
      }
      await this.compareReviews(caseId, seq, prompt, openR, res.ok ? champion : null);
    }
    if (!res.ok) {
      this.log.debug(`Position review unavailable for ${symbol}`, { error: res.error });
      return;
    }

    if (res.value.action === "exit") {
      this.log.info(`Exiting ${symbol} early: ${res.value.reason}`);
      await this.trades.close(symbol, "thesis_invalidated");
    } else if (res.value.action === "tighten") {
      const atr = state.snapshot.f.atr ?? 0;
      if (atr > 0 && (await this.trades.tighten(symbol, atr))) {
        this.log.info(`Tightened the stop on ${symbol}: ${res.value.reason}`);
      }
    }
  }

  private compareReviews(
    candidateId: number,
    seq: number,
    prompt: string,
    openR: number,
    alreadyAsked: string | null
  ): Promise<void> {
    if (!this.deps.config.arena.enabled) return Promise.resolve();
    const models = this.arena
      .models("review")
      .filter((m) => m !== alreadyAsked && this.arena.shouldAsk("review", m, this.rng));
    if (models.length === 0) return Promise.resolve();

    this.comparisons = this.comparisons
      .then(async () => {
        for (const model of models) {
          if (!this.canCompare()) return;
          const res = await this.analyst.decideReview(prompt, model, "review-compare");
          if (!res.ok) continue;
          this.arena.record({
            role: "review",
            model,
            caseKind: "live",
            caseId: candidateId,
            seq,
            t: this.deps.clock.now(),
            decision: res.value.action,
            detail: res.value.reason,
            baselineR: openR,
            costUsd: res.value.costUsd,
            latencyMs: res.value.latencyMs,
            acted: false,
          });
        }
      })
      .catch((e) => this.log.warn("Model comparison failed", { error: errorMessage(e) }));
    return this.deps.awaitJobs ? this.comparisons : Promise.resolve();
  }

  private queueReflection(trade: TradeRow): void {
    this.reflections = this.reflections
      .then(() => this.reflect(trade))
      .catch((e) => this.log.warn("Reflection failed", { error: errorMessage(e) }));
  }

  private async reflect(trade: TradeRow): Promise<void> {
    if (!this.deps.ai.status().available) return;
    const record = this.journal.getStrategy(trade.strategyId);
    const candidate = trade.candidateId ? this.journal.getCandidate(trade.candidateId) : null;

    // A review of a closed trade cannot itself be graded by an outcome, so
    // it goes to whichever model has been measured best at reviewing.
    const res = await this.analyst.reflect(
      trade,
      {
        strategyDescription: record?.spec.description ?? "",
        entryContext: candidate ? describeContext(candidate.features) : {},
      },
      this.arena.champion("review")
    );
    if (!res.ok) return;

    this.journal.updateTrade(trade.id, { reflection: res.value.assessment });
    if (res.value.lesson) {
      const added = this.lessons.add(
        res.value.lesson,
        [
          ...res.value.lessonTags,
          trade.strategyId,
          trade.symbol,
          trade.regime ?? "",
          trade.session ?? "",
        ].filter(Boolean),
        `trade ${trade.id}`
      );
      if (added) this.log.info(`Lesson learned: ${added.text}`);
    }
  }

  // =========================================================================
  // Timers
  // =========================================================================

  private registerJobs(): void {
    const { config, broker, clock } = this.deps;
    const add = (name: string, everyMs: number, run: () => Promise<void>, runNow = true) =>
      this.jobs.push({
        name,
        everyMs,
        lastRun: runNow ? 0 : clock.now(),
        running: false,
        run,
      });

    add("calendar", 6 * 3_600_000, async () => {
      await this.news.refreshCalendar();
    });
    add("news", 5 * 60_000, async () => {
      await this.news.refreshHeadlines();
      await this.news.classifyPending();
    });
    add("briefing", 15 * 60_000, () => this.maybeBrief());
    add("housekeeping", 3_600_000, async () => {
      this.journal.pruneEvents(clock.now() - 14 * 86_400_000);
    });
    if (this.deps.checkContracts) {
      add(
        "contracts",
        4 * 3_600_000,
        async () => {
          const changed = await this.deps.checkContracts?.();
          if (!changed || changed.length === 0) return;
          if (this.trades.openTrades().length > 0) {
            this.log.warn(`Contract rolled for ${changed.join(", ")}; restarting once nothing is open`);
            return;
          }
          const why = `Contract rolled for ${changed.join(", ")}. Restarting to trade the new contract.`;
          this.log.warn(why);
          this.deps.requestRestart?.(why);
        },
        false
      );
    }

    add(
      "models",
      10 * 60_000,
      async () => {
        const job: Record<ArenaRole, string> = {
          entry: "trade decisions",
          review: "position reviews",
        };
        for (const role of ["entry", "review"] as const) {
          const change = this.arena.review(role);
          if (change) {
            this.log.info(
              `Model for ${job[role]} changed from ${change.from} to ${change.to}. ${change.reason}`
            );
          }
        }
        await this.backfillComparisons(6);
      },
      false
    );

    if (config.arena.enabled && config.arena.historyCases > 0) {
      add("replay", 20 * 60_000, async () => {
        if (this.replay.progress().done) return;
        // Scoring is cheap and quick; nothing is judged until all of it is done.
        const step = await this.replay.step({
          maxScored: 400,
          maxAsked: 30,
          canSpend: () => this.canCompare(),
        });
        if (step.scored > 0 || step.asked > 0) {
          this.refreshCalibration(true);
          const p = this.replay.progress();
          this.log.info(
            `Replaying history: ${p.scored} of ${p.cases} opportunities scored, ${p.decided} of ${Math.min(p.target, Math.max(p.passed, p.target))} put to every model`
          );
        }
      });
    }

    if (config.lab.enabled) {
      add("lab", config.lab.intervalMinutes * 60_000, async () => {
        await this.lab.runCycle();
      });
    }

    if (config.compliance.crossAccountGuard) {
      add("other accounts", config.compliance.crossAccountPollSec * 1000, async () => {
        const open = this.trades.openTrades().map((t) => ({ symbol: t.symbol, root: t.vehicle ?? undefined, side: t.side }));
        const clashes = await this.desk.hedged(open);
        if (clashes.length === 0) return;
        const close = async () => {
          for (const c of clashes) await this.closeFor(c.symbol, "hedge_guard", c.reason);
          this.persistRisk();
        };
        // In a replay, jobs already run in turn with the bars. Waiting for
        // a turn from inside one would wait forever.
        if (this.deps.awaitJobs) await close();
        else await this.enqueue(close);
      });
    }

    if (broker.mode === "live") {
      add("vpn", 60_000, async () => {
        const check = this.deps.vpnCheck ?? (() => detectVpn());
        const next = await check();
        if (next.active && !this.vpn.active) {
          this.log.warn(`${next.detail}. Live orders are blocked until it is disconnected.`);
        }
        this.vpn = next;
      });
      add("balance", 60_000, async () => {
        const res = await broker.account();
        if (!res.ok) {
          this.brokerOk = false;
          this.brokerDetail = res.error;
          return;
        }
        this.brokerOk = true;
        // The broker's balance is authoritative when nothing is open.
        if (this.trades.openTrades().length === 0) {
          this.desk.sync(res.value.balance, true);
          this.persistRisk();
        }
        for (const b of this.books) await b.syncBalance();
      });
      add(
        "reconnect",
        10 * 60_000,
        async () => {
          if (!this.brokerOk) await this.connectBroker();
          for (const b of this.books) await b.reconnect();
        },
        false
      );
    }
  }

  /** Write a session briefing before the regular session and at the evening open. */
  private async maybeBrief(): Promise<void> {
    const { clock, ai } = this.deps;
    const now = clock.now();
    const p = ctParts(now);
    const m = p.minuteOfDay;
    const session =
      m >= 7 * 60 && m < 8 * 60 + 30
        ? "regular"
        : m >= 17 * 60 + 5 && m < 18 * 60
          ? "evening"
          : null;
    if (!session) return;
    if (!isTradableTime(now, this.risk.session) && session !== "regular") return;

    const key = `${tradingDay(now)}:${session}`;
    if (this.kv.get<string>("last_briefing") === key) return;
    if (!ai.status().available) return;

    const instruments = [...this.symbols.values()]
      .filter((s) => s.snapshot && s.price !== null)
      .map((s) => {
        const f = (s.snapshot as FeatureSnapshot).f;
        return {
          symbol: s.instrument.symbol,
          name: s.instrument.name,
          price: s.price as number,
          context: describeContext(f),
          levels: {
            prior_day_high: f.prior_high ?? 0,
            prior_day_low: f.prior_low ?? 0,
            overnight_high: f.on_high ?? 0,
            overnight_low: f.on_low ?? 0,
            session_vwap: Number((f.vwap ?? 0).toFixed(2)),
          },
        };
      });
    if (instruments.length === 0) return;

    const res = await this.analyst.briefing({
      session: session === "regular" ? "US regular session" : "Evening and overnight session",
      instruments,
      news: this.news.context(now),
      recentResults: this.journal.dailyRows(5).map((d) => ({
        day: d.trading_day as string,
        pnl: d.pnl as number,
        trades: d.trades as number,
      })),
      activeStrategies: this.journal
        .listStrategies(["live"])
        .map((s) => s.name),
    }, this.arena.champion("entry"));
    if (!res.ok) {
      this.log.debug("Briefing unavailable", { error: res.error });
      return;
    }

    this.briefing = { ...res.value, at: now, session };
    this.kv.set("last_briefing", key);
    this.kv.set("briefing", this.briefing);
    this.journal.upsertDaily(tradingDay(now), {
      startBalance: this.risk.state.dayStartBalance,
      briefing: res.value.summary,
    });
    this.log.info(`Session briefing written (${session})`);
  }

  private persistRisk(): void {
    this.desk.persist();
  }

  /** Periodic work. Safe to call often; each part rate-limits itself. */
  async tick(): Promise<void> {
    if (this.ticking || !this.started) return;
    this.ticking = true;
    const { clock, awaitJobs } = this.deps;
    const now = clock.now();

    try {
      if (this.risk.rollover(now)) {
        const s = this.risk.state;
        this.journal.upsertDaily(s.tradingDay, {
          startBalance: s.dayStartBalance,
          lossFloor: s.lossFloor,
        });
        this.log.info(
          `New trading day ${s.tradingDay}. Balance $${s.balance.toFixed(2)}, loss limit at $${s.lossFloor.toFixed(2)}.`
        );
        this.persistRisk();
      }
      for (const b of this.books) b.newDay(now);

      // In a replay, prices only arrive with bars, which already did this.
      if (!awaitJobs) await this.enqueue(() => this.afterPrices());

      for (const [id, a] of this.approvals) {
        if (now >= a.expiresAt) {
          this.approvals.delete(id);
          this.journal.updateCandidate(id, {
            stage: "approval",
            action: "skipped",
            reason: "Approval was not given in time",
          });
        }
      }

      if (now - this.lastEquityAt >= 60_000) {
        this.lastEquityAt = now;
        const s = this.risk.state;
        this.journal.insertEquity({
          t: Math.floor(now / 60_000) * 60_000,
          balance: s.balance,
          equity: this.risk.equity,
          unrealized: s.unrealized,
          dayPnl: this.risk.dayPnl,
          lossFloor: s.lossFloor,
        });
      }

      const due = this.jobs.filter((j) => !j.running && now - j.lastRun >= j.everyMs);
      const runs = due.map(async (job) => {
        job.running = true;
        job.lastRun = now;
        try {
          await job.run();
        } catch (e) {
          this.log.warn(`Job "${job.name}" failed`, { error: errorMessage(e) });
        } finally {
          job.running = false;
        }
      });
      if (awaitJobs) await Promise.all(runs);
    } finally {
      this.ticking = false;
    }
  }

  /** Wait for queued bars and reflections to finish. */
  async idle(): Promise<void> {
    await this.processing;
    await this.reflections;
    await this.comparisons;
  }

  // =========================================================================
  // Controls
  // =========================================================================

  halt(reason = "Halted from the dashboard"): void {
    this.risk.halt(reason, false);
    this.persistRisk();
    for (const b of this.books) b.halt(reason);
    this.log.warn(`Trading halted: ${reason}`);
  }

  resume(): void {
    this.risk.resume();
    this.persistRisk();
    for (const b of this.books) b.resume();
    this.log.info("Trading resumed");
  }

  arm(): void {
    this.risk.arm(this.deps.clock.now());
    this.persistRisk();
    this.log.info("Live trading armed for today");
  }

  disarm(): void {
    this.risk.disarm();
    this.persistRisk();
    this.log.info("Live trading disarmed");
  }

  /** What Topstep allows in each product as things stand, before any news. */
  limits() {
    const calm: NewsWindow = { blackout: false, sizeCap: false };
    const venue = venueMaxMini(this.risk.rules, this.risk.state.dayStartBalance);
    return {
      venueMaxMini: venue,
      engineMaxMini: this.deps.config.risk.maxMiniEquivalents,
      scaling: this.risk.rules.scalingPlan !== null,
      products: [...this.symbols.values()].map(({ instrument: i }) => ({
        // Limits are set per contract, so the row names the contract size.
        symbol: i.root,
        market: i.symbol,
        name: i.contractName,
        weight: i.miniEquivalent,
        max: this.risk.maxContracts(i, calm),
        topstepMax: Math.min(
          Math.floor(venue / i.miniEquivalent + 1e-9),
          productMaxContracts(
            this.risk.rules,
            i.root,
            i.miniEquivalent,
            this.risk.state.dayStartBalance
          )
        ),
        restricted: i.root in this.risk.rules.productLimits,
        priceLimit: this.desk.priceLimit(i, this.symbols.get(i.symbol)?.price ?? null) ?? null,
      })),
    };
  }

  /** The accounts on the login, and which one is in use. */
  accounts(force = false) {
    return this.desk.list(force);
  }

  /** Trade a different account from now on. Waits its turn behind any bar being processed. */
  selectAccount(id: string) {
    return this.enqueueResult(async () => {
      const res = await this.desk.select(id);
      this.brokerOk = this.desk.ready;
      this.brokerDetail = this.desk.detail;
      if (res.ok) {
        this.positions = [];
        this.positionsAt = 0;
      }
      return res;
    });
  }

  saveAccountSettings(id: string, settings: AccountSettings) {
    return this.enqueueResult(() => this.desk.saveSettings(id, settings));
  }

  recordPayout(amount: number) {
    return this.enqueueResult(() => this.desk.recordPayout(amount));
  }

  /** Close everything and stop trading until resumed. */
  async killSwitch(): Promise<string[]> {
    this.halt("Kill switch");
    for (const id of this.approvals.keys()) this.rejectApproval(id, "Kill switch");
    return this.enqueueResult(async () => {
      const failed = await this.trades.flattenAll("manual", "Kill switch");
      for (const b of this.books) failed.push(...(await b.flattenAll("manual", "Kill switch")));
      return failed;
    });
  }

  private enqueueResult<T>(work: () => Promise<T>): Promise<T> {
    const result = this.processing.then(work);
    this.processing = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  pendingApprovals(): PendingApproval[] {
    return [...this.approvals.values()];
  }

  async approve(candidateId: number): Promise<Result<TradeRow>> {
    const a = this.approvals.get(candidateId);
    if (!a) return err("That approval is no longer pending");
    this.approvals.delete(candidateId);

    return this.enqueueResult(async () => {
      const { clock, config } = this.deps;
      const state = this.symbols.get(a.candidate.symbol);
      if (!state) return err("Unknown instrument");
      if (clock.now() >= a.expiresAt) {
        this.journal.updateCandidate(candidateId, {
          stage: "approval",
          action: "skipped",
          reason: "Approval came after the offer expired",
        });
        return err("The offer has expired");
      }

      // Conditions may have changed while the offer was waiting.
      const check = this.risk.checkEntry(
        a.candidate,
        state.instrument,
        await this.entryContext(a.candidate, state.instrument, 1, true)
      );
      if (!check.allowed) {
        this.journal.updateCandidate(candidateId, {
          stage: "risk",
          action: "skipped",
          reason: check.reason,
        });
        return err(check.reason);
      }
      const drift = this.drift(a.candidate, state);
      if (drift !== null && drift > config.pipeline.maxPriceDriftR) {
        const reason = `Price moved ${drift.toFixed(2)}R from the signal before approval`;
        this.journal.updateCandidate(candidateId, {
          stage: "risk",
          action: "skipped",
          reason,
        });
        return err(reason);
      }

      return this.execute(
        candidateId,
        a.candidate,
        { ...check, qty: Math.min(check.qty, a.qty) },
        a.thesis,
        a.plan,
        a.lessonsUsed
      );
    });
  }

  rejectApproval(candidateId: number, reason = "Rejected by you"): boolean {
    if (!this.approvals.delete(candidateId)) return false;
    this.journal.updateCandidate(candidateId, {
      stage: "approval",
      action: "skipped",
      reason,
    });
    return true;
  }

  // =========================================================================
  // Status
  // =========================================================================

  status() {
    const { clock, config, broker, feed, ai } = this.deps;
    const now = clock.now();
    const feedStatus = feed.status();
    return {
      now,
      startedAt: this.startedAt,
      mode: broker.mode,
      autonomy: config.autonomy,
      symbols: config.symbols,
      simulated: feedStatus.simulated,
      aiStub: config.ai.stub,
      broker: {
        name: broker.name,
        connected: this.brokerOk,
        detail: this.brokerOk ? broker.status().detail : this.brokerDetail,
      },
      feed: { ...feedStatus, connected: feedStatus.connected && this.feedOk },
      classifier: (this.deps.classifier ?? ai).status(),
      ai: { ...ai.status(), models: {
        classifier: config.ai.jevModel,
        analyst: config.ai.analystModel,
        fast: config.ai.fastModel,
        research: config.ai.researchModel,
      } },
      news: {
        calendarFresh: this.news.calendarFresh(now),
        lastHeadlineFetch: this.news.lastHeadlineFetch,
        lastError: this.news.lastError,
      },
      vpn: this.vpn,
      account: this.desk.status(),
      calibration: this.calibration
        ? {
            source: this.calibrationSource,
            n: this.calibration.n,
            auc: this.calibration.auc,
            trusted: this.calibration.trusted,
            baseRate: this.calibration.baseRate,
            brierRaw: this.calibration.brierRaw,
            brierCalibrated: this.calibration.brierCalibrated,
          }
        : null,
      lab: {
        running: this.lab.running,
        last: this.lab.lastReport,
        progress: this.lab.progress(),
        history: this.lab.historyStatus(),
      },
      replay: this.replay.progress(),
      models: {
        comparing: config.arena.enabled,
        entry: this.arena.championInfo("entry"),
        review: this.arena.championInfo("review"),
      },
      briefing: this.briefing ?? this.kv.get("briefing") ?? null,
      shadowTracking: this.shadow.size,
      // Judged in paper mode too, so the console says how close real orders are.
      production: this.refreshProduction().map((v) => ({
        id: v.id,
        name: v.name,
        cleared: v.cleared,
        reason: v.reason,
        liveDays: v.forward.days,
        liveOutcomes: v.forward.outcomes,
        liveAvgR: Number(v.forward.avgR.toFixed(3)),
      })),
    };
  }

  watchlist() {
    const now = this.deps.clock.now();
    return [...this.symbols.values()].map((s) => {
      const f = s.snapshot?.f;
      const news = this.news.newsWindow(now, s.instrument.group, {
        blackoutBeforeMin: this.deps.config.risk.newsBlackoutBeforeMin,
        blackoutAfterMin: this.deps.config.risk.newsBlackoutAfterMin,
        sizeCapWindowMin: this.deps.config.compliance.newsSizeCapWindowMin,
      });
      return {
        symbol: s.instrument.symbol,
        name: s.instrument.name,
        contractId: s.instrument.contractId ?? null,
        market: s.market,
        dataContractId: s.instrument.dataContractId ?? null,
        // The sizes it trades in, largest first: ["NQ", "MNQ"]
        sizes: s.vehicle ? [s.vehicle.root, s.instrument.root] : [s.instrument.root],
        vehicle: s.vehicle?.root ?? null,
        price: s.price,
        priceAt: s.priceT,
        stale: s.priceT > 0 && now - s.priceT > 3 * 60_000,
        ready: s.snapshot !== null,
        context: f ? describeContext(f) : null,
        levels: f
          ? {
              vwap: f.vwap,
              priorHigh: f.prior_high,
              priorLow: f.prior_low,
              dayHigh: f.day_high,
              dayLow: f.day_low,
              orHigh: f.or_complete ? f.or_high : null,
              orLow: f.or_complete ? f.or_low : null,
              atr: f.atr,
            }
          : null,
        news,
        holding: this.trades.has(s.instrument.symbol),
      };
    });
  }

  calibrationModel(): CalibrationModel | null {
    return this.calibration;
  }
}
