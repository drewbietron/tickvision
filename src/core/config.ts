/**
 * Application configuration, parsed from environment variables.
 *
 * `loadConfig` is pure (takes an env map) so it can be tested without touching
 * the process environment. Bun loads `.env` automatically.
 */

import { CPI, SESSION, parseProductLimits, type PayoutPath } from "../topstep/rules";
import { marketOf } from "./instruments";
import { DEFAULT_HOLIDAYS, parseHm } from "./time";
import type { TradingMode } from "./types";

/**
 * Every market the Topstep gateway offers, each named by its full-size
 * contract (see core/instruments.ts). Whether a trade goes in the full
 * size or the micro is decided when it is sized. The grains and livestock
 * carry their own, shorter hours.
 */
export const DEFAULT_SYMBOLS =
  "NQ,ES,YM,RTY,NKD,CL,NG,HO,RB,GC,SI,HG,PL,BTC,ETH,ZN,ZB,ZF,ZT,UB,TN,6E,6B,6A,6J,6C,6S,6M,6N,ZC,ZW,ZS,ZM,ZL,LE,HE";

export type AccountType = "combine" | "xfa" | "practice";
export type FeedKind = "projectx" | "sim";
export type BracketMode = "auto" | "native" | "managed";
/** auto: the engine places approved trades itself. approve: a human confirms each entry. */
export type Autonomy = "auto" | "approve";

export interface AppConfig {
  mode: TradingMode;
  autonomy: Autonomy;
  feed: FeedKind;
  symbols: string[];
  /**
   * Load the bundled example strategies (src/strategies/library.ts). Off by
   * default: they are examples to read and adapt, not recommendations.
   */
  exampleStrategies: boolean;
  dataDir: string;
  logDir: string;

  topstep: {
    userName: string;
    apiKey: string;
    /**
     * The accounts this engine may trade, by Topstep account id. It never
     * trades, or is pointed at, an account that is not listed. The list is
     * set here and nowhere else: the dashboard chooses among these accounts
     * and cannot add to them.
     */
    allowedAccounts: string[];
    /**
     * The account to start on, if it is on the list. The account in use is
     * chosen on the dashboard and remembered; this is only where it begins.
     */
    accountId?: number;
    /**
     * What is known about that account. These describe one account, so they
     * are not applied to any other that is selected later.
     */
    accountType?: AccountType;
    accountSize?: number;
    /** Express Funded: the payout path chosen at activation */
    payoutPath?: PayoutPath;
    /** Whether the payout cap is doubled, for a Combine bought with a Daily Loss Limit */
    payoutCapDoubled: boolean;
    /** Replaces Topstep's temporary ceilings on volatile products */
    productLimits?: Record<string, number>;
    bracketMode: BracketMode;
  };

  ai: {
    apiKey: string;
    baseUrl: string;
    jevModel: string;
    /** Entry decisions: the highest-stakes call, so the strongest model */
    analystModel: string;
    /** Position reviews and post-trade reflections */
    fastModel: string;
    /** Strategy ideation and daily review */
    researchModel: string;
    dailyBudgetUsd: number;
    monthlyBudgetUsd: number;
    /**
     * The classifier's own budget. It costs about a hundredth of a cent a
     * call, so it keeps scoring, and being graded on, every opportunity after
     * the models' budget is spent.
     */
    jevDailyBudgetUsd: number;
    jevMonthlyBudgetUsd: number;
    /** When the classifier or LLM is unavailable, refuse to open new trades */
    failClosed: boolean;
    /** Answer AI requests locally with placeholder output. Simulated feed only. */
    stub: boolean;
  };

  /**
   * Questions asked on the console, by voice or typed. Budgeted apart from
   * the AI that trades, so asking can never use up what trading needs.
   */
  ask: {
    model: string;
    /**
     * OpenRouter reasoning effort, or null to leave it to the model. Some
     * models reason by default and hold back every word until they finish;
     * a low effort lets a spoken answer start in about a second.
     */
    reasoningEffort: string | null;
    /** The voice answers are spoken in unless the console picks another, "model|voice" */
    voice: string;
    dailyBudgetUsd: number;
    monthlyBudgetUsd: number;
  };

  risk: {
    /** Fraction of remaining drawdown cushion risked per trade */
    riskPerTradePct: number;
    maxRiskPerTradeUsd: number;
    /** Stop trading for the day after losing this fraction of the cushion */
    dailyLossPctOfCushion: number;
    /** Hard cap on exposure in mini-equivalents, on top of the venue limit */
    maxMiniEquivalents: number;
    maxConcurrentPositions: number;
    /** Trades a day at most; 0 is no cap */
    maxTradesPerDay: number;
    maxConsecutiveLosses: number;
    cooldownMinutes: number;
    /** Halt and flatten when cushion above the loss floor falls to this fraction of the MLL */
    cushionHaltPct: number;
    /** Stop opening trades this many minutes before the hard close */
    noEntryMinutesBeforeClose: number;
    /** Flatten this many minutes before the hard close */
    flattenMinutesBeforeClose: number;
    hardCloseMin: number;
    newsBlackoutBeforeMin: number;
    newsBlackoutAfterMin: number;
    /** Lock in the day once day P&L reaches this fraction of the consistency ceiling */
    consistencySafety: number;
    /**
     * Express Funded, Standard path: once a day is this far past the $150 that
     * makes it a winning day, only the surplus is put at risk.
     */
    winningDayBufferUsd: number;
    /** Balance to leave in the account after a payout. Defaults to the loss limit. */
    payoutReserveUsd?: number;
    /** Room kept beyond Topstep's 2% from an exchange price limit, as a fraction */
    priceLimitMargin: number;
    /**
     * Send a trade in whole contracts when the budget buys at least one:
     * ten micros carry the same exposure for about three times the fees.
     * The micro carries it when a whole contract does not fit.
     */
    preferMini: boolean;
    holidays: string[];
    /** Whether Topstep's optional Daily Loss Limit is enabled on the account */
    dailyLossLimitEnabled: boolean;
    /**
     * The account's current Maximum Loss Limit level, from the TopstepX
     * dashboard. The API does not report it, so without this the engine has
     * to infer it from the balance.
     */
    lossFloorOverride?: number;
  };

  pipeline: {
    signalTimeframe: "5m";
    /** Minimum raw classifier probability before calibration data exists */
    jevMinProbability: number;
    jevMinQuality: number;
    /** Minimum calibrated expected value, in R, to escalate to the LLM */
    minExpectedR: number;
    /** Labeled samples required before calibrated probabilities are trusted */
    calibrationMinSamples: number;
    llmMinConfidence: number;
    /** Classify candidates from shadow strategies too, to build calibration data */
    classifyShadow: boolean;
    /** In paper mode, let strategies still in shadow testing place paper trades */
    paperTradesShadow: boolean;
    /** Signal bars between thesis reviews of an open position */
    reviewEveryBars: number;
    /** Skip an entry if price moved this far (in R) while it was being analyzed */
    maxPriceDriftR: number;
  };

  compliance: {
    /** Refuse to send live orders while a VPN is connected (Topstep ToU s.28) */
    blockOnVpn: boolean;
    /** Live trading stays disarmed each trading day until a human arms it */
    requireDailyArm: boolean;
    /** Seconds a proposed trade waits for approval before it expires */
    approvalTimeoutSec: number;
    /** Minimum minutes between entries, to stay clear of rapid-fire trading */
    minMinutesBetweenEntries: number;
    /** Exposure cap, as a fraction of the venue limit, near major scheduled news */
    newsSizeCapPct: number;
    newsSizeCapWindowMin: number;
    /** Strategies holding for fewer bars than this on average are rejected */
    minAvgHoldBars: number;
    /**
     * Off unless asked for. When on, the engine reads the positions of the
     * other accounts on the login, and will not hold the opposite side of
     * them. It never trades them either way.
     */
    crossAccountGuard: boolean;
    /**
     * family: opposite positions in correlated products count, such as MNQ
     * against ES. underlying: only the same market counts, such as MNQ
     * against NQ.
     */
    crossAccountScope: "family" | "underlying";
    /** Seconds between looks at the other accounts while a position is open */
    crossAccountPollSec: number;
  };

  /**
   * Which model does each job is measured, not set. The models named under
   * `ai` are only where the measurement starts.
   */
  arena: {
    enabled: boolean;
    /** Models compared on trade decisions; the first is the starting point */
    entryModels: string[];
    /** Models compared on open-position reviews */
    reviewModels: string[];
    /** Models compared on inventing strategies */
    ideationModels: string[];
    /** Graded cases a model needs before it can be judged */
    minSamples: number;
    /** Graded cases in common needed to call two models equally good */
    equalSamples: number;
    /** Odds required before changing model */
    evidence: number;
    /** How much worse, in R, a cheaper model may be and still count as equal */
    marginR: number;
    /** Comparisons stop once this share of the daily AI budget is spent */
    budgetShare: number;
    /** Opportunities from price history to put to the models; 0 turns the replay off */
    historyCases: number;
    /** Replay only history after this time, to stay clear of a model's training data */
    historyAfter?: number;
    /** Days of history the replay is built from, when no date is set */
    historyDays: number;
  };

  lab: {
    enabled: boolean;
    /** Ask the research model for new strategy ideas. Off unless the user turns it on. */
    aiIdeas: boolean;
    /** Days of history the lab tests against; 0 for everything stored */
    historyDays: number;
    /** Minutes between research cycles while the engine is running */
    intervalMinutes: number;
    /** Variants tested in each cycle. Testing is cheap; the bar rises with the count */
    testsPerCycle: number;
    maxLiveStrategies: number;
    maxShadowStrategies: number;
  };

  server: {
    host: string;
    port: number;
  };
}

type Env = Record<string, string | undefined>;

function num(env: Env, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`Config ${key}="${raw}" is not a number`);
  }
  return n;
}

function bool(env: Env, key: string, fallback: boolean): boolean {
  const raw = env[key]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  throw new Error(`Config ${key}="${env[key]}" is not a boolean`);
}

function oneOf<T extends string>(
  env: Env,
  key: string,
  allowed: readonly T[],
  fallback: T
): T {
  const raw = env[key]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return fallback;
  if (!(allowed as readonly string[]).includes(raw)) {
    throw new Error(
      `Config ${key}="${env[key]}" must be one of: ${allowed.join(", ")}`
    );
  }
  return raw as T;
}

export function loadConfig(env: Env = Bun.env): AppConfig {
  const accountIdRaw = env.TOPSTEP_ACCOUNT_ID ?? env.PROJECTX_ACCOUNT_ID;
  const accountId = accountIdRaw ? Number(accountIdRaw) : undefined;

  const listed = (env.TOPSTEP_ALLOWED_ACCOUNTS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const id of listed) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
      throw new Error(
        `TOPSTEP_ALLOWED_ACCOUNTS: "${id}" is not an account id. List the ids shown by: bun run accounts`
      );
    }
  }
  // The list is the only thing that gives permission. An account named as
  // the one to start on is not thereby allowed: that setting may be left
  // over from another use of the same login.
  const allowedAccounts = [...new Set(listed)];

  const accountTypeRaw = env.TOPSTEP_ACCOUNT_TYPE?.trim().toLowerCase();
  const accountSizeRaw = env.TOPSTEP_ACCOUNT_SIZE?.trim();

  // Markets are named by their full-size contract. A contract root from an
  // older list ("MNQ") is read as its market ("NQ").
  const symbols = [
    ...new Set(
      // No markets are chosen for the user, except on simulated prices.
      (env.SYMBOLS ?? (env.FEED === "sim" ? DEFAULT_SYMBOLS : ""))
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
        .map((s) => marketOf(s) ?? s)
    ),
  ];

  const feed = oneOf<FeedKind>(env, "FEED", ["projectx", "sim"], "projectx");
  const aiStub = bool(env, "AI_STUB", false);
  // Placeholder AI output must never reach a real market or a real order.
  if (aiStub && feed !== "sim") {
    throw new Error("AI_STUB=true is only allowed with FEED=sim");
  }
  // Simulated fills unless the user asks for real orders with
  // TRADING_MODE=live. In live mode, which setups become orders is decided
  // per account: a Practice account, holding no money, takes every one; a
  // Combine or Express Funded account only those of strategies cleared for
  // real money (src/learning/production.ts). Simulated prices are always paper.
  const requestedMode = oneOf<TradingMode>(env, "TRADING_MODE", ["paper", "live"], "paper");
  if (feed === "sim" && requestedMode === "live") {
    throw new Error("FEED=sim cannot be combined with TRADING_MODE=live");
  }

  const list = (key: string, fallback: string[], first: string): string[] => {
    const raw = env[key]?.trim();
    const items = raw
      ? raw.split(",").map((s) => s.trim()).filter(Boolean)
      : fallback;
    // The configured model for the job always takes part, and goes first.
    return [...new Set([first, ...items])];
  };
  const analystModel = env.LLM_MODEL ?? "anthropic/claude-fable-5.1";
  const fastModel = env.LLM_MODEL_FAST ?? "anthropic/claude-opus-5.5";
  const researchModel = env.LLM_MODEL_RESEARCH ?? "anthropic/claude-fable-5.1";

  const historyAfter = (raw: string | undefined): number | undefined => {
    if (!raw?.trim()) return undefined;
    const t = Date.parse(raw);
    if (!Number.isFinite(t)) {
      throw new Error(`Config ARENA_HISTORY_AFTER="${raw}" is not a date`);
    }
    return t;
  };

  const holidays = env.HOLIDAYS
    ? env.HOLIDAYS.split(",").map((s) => s.trim())
    : DEFAULT_HOLIDAYS;

  // Topstep blocks new positions around a CPI release. The engine's own
  // window around every major release must not be narrower.
  const blackoutBefore = num(env, "NEWS_BLACKOUT_BEFORE_MIN", 10);
  const blackoutAfter = num(env, "NEWS_BLACKOUT_AFTER_MIN", 10);
  if (blackoutBefore < CPI.beforeMin || blackoutAfter < CPI.afterMin) {
    throw new Error(
      `NEWS_BLACKOUT_BEFORE_MIN and NEWS_BLACKOUT_AFTER_MIN cannot be under ${CPI.beforeMin}: Topstep restricts trading for that long either side of a CPI release`
    );
  }
  const hardClose = parseHm(env.HARD_CLOSE_CT ?? SESSION.flatBy);
  if (hardClose > parseHm(SESSION.flatBy)) {
    throw new Error(
      `HARD_CLOSE_CT cannot be later than ${SESSION.flatBy}, when Topstep requires positions to be closed`
    );
  }

  return {
    mode: requestedMode,
    autonomy: oneOf<Autonomy>(env, "AUTONOMY", ["auto", "approve"], "auto"),
    feed,
    symbols,
    exampleStrategies: bool(env, "EXAMPLE_STRATEGIES", feed === "sim"),
    dataDir: env.DATA_DIR ?? "./data",
    logDir: env.LOG_DIR ?? "./logs",

    topstep: {
      userName: env.TOPSTEP_USERNAME ?? env.PROJECTX_USERNAME ?? "",
      apiKey: env.TOPSTEP_API_KEY ?? env.PROJECTX_API_KEY ?? "",
      allowedAccounts,
      accountId:
        accountId !== undefined && Number.isFinite(accountId)
          ? accountId
          : undefined,
      accountType: accountTypeRaw
        ? oneOf<AccountType>(
            env,
            "TOPSTEP_ACCOUNT_TYPE",
            ["combine", "xfa", "practice"],
            "combine"
          )
        : undefined,
      accountSize: accountSizeRaw
        ? num(env, "TOPSTEP_ACCOUNT_SIZE", 50_000)
        : undefined,
      payoutPath: env.TOPSTEP_PAYOUT_PATH?.trim()
        ? oneOf<PayoutPath>(
            env,
            "TOPSTEP_PAYOUT_PATH",
            ["standard", "consistency"],
            "standard"
          )
        : undefined,
      payoutCapDoubled: bool(env, "TOPSTEP_PAYOUT_CAP_DOUBLED", false),
      productLimits: parseProductLimits(env.TOPSTEP_PRODUCT_LIMITS),
      bracketMode: oneOf(
        env,
        "BRACKET_MODE",
        ["auto", "native", "managed"],
        "auto"
      ),
    },

    ai: {
      apiKey: env.OPENROUTER_API_KEY ?? "",
      baseUrl: env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api",
      jevModel: env.JEV_MODEL ?? "typesafe/jev-1.13",
      analystModel,
      fastModel,
      researchModel,
      dailyBudgetUsd: num(env, "AI_DAILY_BUDGET_USD", 5),
      monthlyBudgetUsd: num(env, "AI_MONTHLY_BUDGET_USD", 75),
      jevDailyBudgetUsd: num(env, "JEV_DAILY_BUDGET_USD", 1),
      jevMonthlyBudgetUsd: num(env, "JEV_MONTHLY_BUDGET_USD", 10),
      failClosed: bool(env, "AI_FAIL_CLOSED", true),
      stub: aiStub,
    },

    ask: {
      // Measured 2026-09-30 on a snapshot-sized prompt, first spoken text:
      // opus-5.5 6-7 s at any effort; sonnet-5.5 at low effort about 1 s;
      // haiku-4.5 about 1 s with no effort set, 3 s with one.
      model: env.ASK_MODEL ?? "anthropic/claude-sonnet-5.5",
      reasoningEffort: ["", "none", "off"].includes(env.ASK_REASONING_EFFORT ?? "low") ? null : (env.ASK_REASONING_EFFORT ?? "low"),
      voice: env.ASK_VOICE ?? "deepgram/aura-2|aura-2-thalia-en",
      dailyBudgetUsd: num(env, "ASK_DAILY_BUDGET_USD", 1),
      monthlyBudgetUsd: num(env, "ASK_MONTHLY_BUDGET_USD", 20),
    },

    risk: {
      riskPerTradePct: num(env, "RISK_PER_TRADE_PCT", 0.06),
      maxRiskPerTradeUsd: num(env, "MAX_RISK_PER_TRADE_USD", 200),
      dailyLossPctOfCushion: num(env, "DAILY_LOSS_PCT_OF_CUSHION", 0.25),
      maxMiniEquivalents: num(env, "MAX_MINI_EQUIVALENTS", 2),
      maxConcurrentPositions: num(env, "MAX_CONCURRENT_POSITIONS", 2),
      // No cap by default: a strategy that keeps finding setups keeps trading,
      // within the loss budget, the cooldown and the spacing between entries.
      maxTradesPerDay: num(env, "MAX_TRADES_PER_DAY", 0),
      maxConsecutiveLosses: num(env, "MAX_CONSECUTIVE_LOSSES", 3),
      cooldownMinutes: num(env, "COOLDOWN_MINUTES", 60),
      cushionHaltPct: num(env, "CUSHION_HALT_PCT", 0.25),
      noEntryMinutesBeforeClose: num(env, "NO_ENTRY_MINUTES_BEFORE_CLOSE", 25),
      flattenMinutesBeforeClose: num(env, "FLATTEN_MINUTES_BEFORE_CLOSE", 10),
      hardCloseMin: hardClose,
      newsBlackoutBeforeMin: blackoutBefore,
      newsBlackoutAfterMin: blackoutAfter,
      consistencySafety: num(env, "CONSISTENCY_SAFETY", 0.8),
      winningDayBufferUsd: num(env, "WINNING_DAY_BUFFER_USD", 50),
      payoutReserveUsd: env.PAYOUT_RESERVE_USD?.trim()
        ? num(env, "PAYOUT_RESERVE_USD", 0)
        : undefined,
      priceLimitMargin: num(env, "PRICE_LIMIT_MARGIN_PCT", 0.5) / 100,
      preferMini: bool(env, "PREFER_MINI", true),
      holidays,
      dailyLossLimitEnabled: bool(env, "TOPSTEP_DAILY_LOSS_LIMIT", false),
      lossFloorOverride: env.RISK_LOSS_FLOOR?.trim()
        ? num(env, "RISK_LOSS_FLOOR", 0)
        : undefined,
    },

    pipeline: {
      signalTimeframe: "5m",
      jevMinProbability: num(env, "JEV_MIN_PROBABILITY", 0.55),
      jevMinQuality: num(env, "JEV_MIN_QUALITY", 1.5),
      minExpectedR: num(env, "MIN_EXPECTED_R", 0.1),
      calibrationMinSamples: num(env, "CALIBRATION_MIN_SAMPLES", 60),
      llmMinConfidence: num(env, "LLM_MIN_CONFIDENCE", 0.55),
      classifyShadow: bool(env, "CLASSIFY_SHADOW", true),
      paperTradesShadow: bool(env, "PAPER_TRADES_SHADOW", true),
      reviewEveryBars: num(env, "REVIEW_EVERY_BARS", 3),
      maxPriceDriftR: num(env, "MAX_PRICE_DRIFT_R", 0.25),
    },

    compliance: {
      blockOnVpn: bool(env, "BLOCK_ON_VPN", true),
      requireDailyArm: bool(env, "REQUIRE_DAILY_ARM", false),
      approvalTimeoutSec: num(env, "APPROVAL_TIMEOUT_SEC", 180),
      minMinutesBetweenEntries: num(env, "MIN_MINUTES_BETWEEN_ENTRIES", 5),
      newsSizeCapPct: num(env, "NEWS_SIZE_CAP_PCT", 0.5),
      newsSizeCapWindowMin: num(env, "NEWS_SIZE_CAP_WINDOW_MIN", 30),
      minAvgHoldBars: num(env, "MIN_AVG_HOLD_BARS", 3),
      crossAccountGuard: bool(env, "CROSS_ACCOUNT_GUARD", false),
      crossAccountScope: oneOf(env, "CROSS_ACCOUNT_SCOPE", ["family", "underlying"], "family"),
      crossAccountPollSec: num(env, "CROSS_ACCOUNT_POLL_SEC", 15),
    },

    arena: {
      enabled: bool(env, "MODEL_ARENA", true),
      entryModels: list(
        "MODELS_ENTRY",
        [
          "anthropic/claude-opus-5.5",
          "anthropic/claude-sonnet-5.5",
          "openai/gpt-5.6-sol",
          "google/gemini-3.8-flash",
        ],
        analystModel
      ),
      reviewModels: list(
        "MODELS_REVIEW",
        ["anthropic/claude-sonnet-5.5", "google/gemini-3.8-flash", "openai/gpt-5.6-luna"],
        fastModel
      ),
      ideationModels: list(
        "MODELS_RESEARCH",
        ["anthropic/claude-opus-5.5", "openai/gpt-5.6-sol", "google/gemini-3.8-flash"],
        researchModel
      ),
      minSamples: num(env, "ARENA_MIN_SAMPLES", 40),
      equalSamples: num(env, "ARENA_EQUAL_SAMPLES", 80),
      evidence: num(env, "ARENA_EVIDENCE", 8),
      marginR: num(env, "ARENA_MARGIN_R", 0.05),
      budgetShare: num(env, "ARENA_BUDGET_SHARE", 0.7),
      historyCases: num(env, "ARENA_HISTORY_CASES", 150),
      historyAfter: historyAfter(env.ARENA_HISTORY_AFTER),
      historyDays: num(env, "ARENA_HISTORY_DAYS", 180),
    },

    lab: {
      enabled: bool(env, "LAB_ENABLED", true),
      aiIdeas: bool(env, "AI_STRATEGY_IDEAS", false),
      // 0 is everything stored. History is streamed a month at a time, so
      // the cost of more is processor time a cycle, not memory; see
      // docs/OPERATIONS.md, "How much history".
      historyDays: num(env, "LAB_HISTORY_DAYS", 0),
      intervalMinutes: num(env, "LAB_INTERVAL_MINUTES", 15),
      testsPerCycle: num(env, "LAB_TESTS_PER_CYCLE", 32),
      maxLiveStrategies: num(env, "LAB_MAX_LIVE", 6),
      maxShadowStrategies: num(env, "LAB_MAX_SHADOW", 40),
    },

    server: {
      // Loopback only: the dashboard exposes halt/flatten controls.
      host: env.DASHBOARD_HOST ?? "127.0.0.1",
      port: num(env, "DASHBOARD_PORT", 4317),
    },
  };
}

/** Config with secrets removed, safe to log or send to the dashboard. */
export function redactConfig(config: AppConfig): unknown {
  return {
    ...config,
    topstep: {
      ...config.topstep,
      userName: config.topstep.userName ? "<set>" : "<missing>",
      apiKey: config.topstep.apiKey ? "<set>" : "<missing>",
    },
    ai: { ...config.ai, apiKey: config.ai.apiKey ? "<set>" : "<missing>" },
  };
}
