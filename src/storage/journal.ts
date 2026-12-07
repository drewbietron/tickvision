/**
 * Journal: typed access to everything the system records. The engine writes
 * here; the learning loop and the dashboard read from here.
 */

import type { AiCallRecord, AiLedger } from "../clients/openrouter";
import type { Clock } from "../core/clock";
import { tradingDay } from "../core/time";
import type {
  Bar,
  Candidate,
  ExitReason,
  Features,
  ManagementPlan,
  Side,
  Timeframe,
  TradingMode,
} from "../core/types";
import type { StrategySpec } from "../strategies/dsl";
import type { DayResult, PayoutRecord } from "../topstep/program";
import { newestFirst, parseContractKey } from "../market/continuous";
import { accountScope, parseJson, type Db } from "./db";

export type StrategyStatus = "candidate" | "shadow" | "live" | "retired";
/** Where a strategy came from: built in, the lab's variation, an LLM, or the account owner */
export type StrategyOrigin = "seed" | "mutation" | "llm" | "user";

export interface StrategyRecord {
  id: string;
  name: string;
  status: StrategyStatus;
  origin: StrategyOrigin;
  /** The model that proposed it, when an LLM did */
  model: string | null;
  parentId: string | null;
  spec: StrategySpec;
  backtest: unknown;
  notes: string | null;
  createdAt: number;
  updatedAt: number;
}

export type CandidateStage = "scout" | "jev" | "llm" | "risk" | "approval" | "executed";
export type CandidateAction = "traded" | "skipped" | "shadow" | "pending";
export type Outcome = "win" | "loss" | "timeout" | "expired";

export interface CandidateRow {
  id: number;
  t: number;
  tradingDay: string;
  symbol: string;
  strategyId: string;
  strategyName: string;
  side: Side;
  entry: number;
  stop: number;
  target: number;
  riskTicks: number;
  targetR: number;
  regime: string | null;
  session: string | null;
  features: Features;
  plan: ManagementPlan;
  jev: unknown;
  jevP: number | null;
  jevQuality: number | null;
  pCal: number | null;
  expectedR: number | null;
  /** Whether the classifier passed it; null if it was never scored */
  gatePass: boolean | null;
  /** The exact question put to the analyst, kept so other models can be asked the same */
  context: string | null;
  llm: unknown;
  llmDecision: string | null;
  llmConfidence: number | null;
  thesis: string | null;
  stage: CandidateStage;
  action: CandidateAction;
  reason: string | null;
  /** The risk check that stopped it, when one did */
  riskCheck: string | null;
  /** Contracts the risk budget allowed, and the account's limits allowed */
  qtyWanted: number | null;
  qtyAllowed: number | null;
  tradeId: number | null;
  outcome: Outcome | null;
  outcomeR: number | null;
  outcomeT: number | null;
  maeR: number | null;
  mfeR: number | null;
  barsHeld: number | null;
}

export interface TradeRow {
  id: number;
  candidateId: number | null;
  mode: TradingMode;
  symbol: string;
  contractId: string | null;
  /** The instrument the order went in when not `symbol`: a mini for a micro's signal */
  vehicle: string | null;
  strategyId: string;
  strategyName: string;
  side: Side;
  qty: number;
  entryT: number;
  entryPrice: number;
  initialStop: number;
  stopPrice: number;
  targetPrice: number;
  exitT: number | null;
  exitPrice: number | null;
  exitReason: ExitReason | null;
  pnl: number | null;
  fees: number | null;
  rMultiple: number | null;
  maeR: number | null;
  mfeR: number | null;
  status: "open" | "closed";
  thesis: string | null;
  plan: ManagementPlan;
  reflection: string | null;
  regime: string | null;
  session: string | null;
  tradingDay: string;
  lessonsUsed: number[];
  brokerRefs: Record<string, unknown>;
}

export interface EquityPoint {
  t: number;
  balance: number;
  equity: number;
  unrealized: number;
  dayPnl: number;
  lossFloor: number;
}

export interface ExperimentRow {
  id: number;
  t: number;
  strategyId: string;
  strategyName: string;
  origin: string;
  /** The model that proposed the strategy, when an LLM did */
  model?: string | null;
  symbol: string;
  inSample: unknown;
  outSample: unknown;
  verdict: string;
  /** How far it got; see ExperimentStage in src/learning/lab.ts */
  stage?: string | null;
  /** What was tested, apart from its name; see specKey in src/strategies/dsl.ts */
  specKey?: string | null;
  notes: string | null;
}

/** Hypothetical outcomes of the opportunities that reached one step of the pipeline. */
export interface StepOutcomes {
  n: number;
  wins: number;
  sumR: number;
  sumR2: number;
}

export interface NewsRow {
  id: string;
  t: number;
  source: string;
  title: string;
  url: string | null;
  relevance: number | null;
  impact: number | null;
  direction: string | null;
  assets: string[];
  classified: boolean;
}

export interface CalendarRow {
  id: string;
  t: number;
  title: string;
  country: string;
  impact: string;
  forecast: string | null;
  previous: string | null;
}

type Row = Record<string, unknown>;

const CANDIDATE_COLUMNS: Record<string, string> = {
  jev: "jev",
  jevP: "jev_p",
  jevQuality: "jev_quality",
  pCal: "p_cal",
  expectedR: "expected_r",
  gatePass: "gate_pass",
  context: "context",
  llm: "llm",
  llmDecision: "llm_decision",
  llmConfidence: "llm_confidence",
  thesis: "thesis",
  stage: "stage",
  action: "action",
  reason: "reason",
  riskCheck: "risk_check",
  qtyWanted: "qty_wanted",
  qtyAllowed: "qty_allowed",
  tradeId: "trade_id",
  outcome: "outcome",
  outcomeR: "outcome_r",
  outcomeT: "outcome_t",
  maeR: "mae_r",
  mfeR: "mfe_r",
  barsHeld: "bars_held",
};

const TRADE_COLUMNS: Record<string, string> = {
  stopPrice: "stop_price",
  targetPrice: "target_price",
  exitT: "exit_t",
  exitPrice: "exit_price",
  exitReason: "exit_reason",
  pnl: "pnl",
  fees: "fees",
  rMultiple: "r_multiple",
  maeR: "mae_r",
  mfeR: "mfe_r",
  status: "status",
  thesis: "thesis",
  plan: "plan",
  reflection: "reflection",
  brokerRefs: "broker_refs",
  entryPrice: "entry_price",
  qty: "qty",
};

const JSON_FIELDS = new Set(["jev", "llm", "plan", "brokerRefs", "lessonsUsed"]);

function toSql(value: unknown, key: string): string | number | null {
  if (value === undefined || value === null) return null;
  if (JSON_FIELDS.has(key)) return JSON.stringify(value);
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" || typeof value === "string") return value;
  return JSON.stringify(value);
}

function experimentFromRow(r: Row): ExperimentRow {
  return {
    id: r.id as number,
    t: r.t as number,
    strategyId: r.strategy_id as string,
    strategyName: r.strategy_name as string,
    origin: r.origin as string,
    model: (r.model as string) ?? null,
    symbol: r.symbol as string,
    inSample: parseJson<unknown>(r.in_sample as string, null),
    outSample: parseJson<unknown>(r.out_sample as string, null),
    verdict: r.verdict as string,
    stage: (r.stage as string) ?? null,
    specKey: (r.spec_key as string) ?? null,
    notes: (r.notes as string) ?? null,
  };
}

function candidateFromRow(r: Row): CandidateRow {
  return {
    id: r.id as number,
    t: r.t as number,
    tradingDay: r.trading_day as string,
    symbol: r.symbol as string,
    strategyId: r.strategy_id as string,
    strategyName: r.strategy_name as string,
    side: r.side as Side,
    entry: r.entry as number,
    stop: r.stop as number,
    target: r.target as number,
    riskTicks: r.risk_ticks as number,
    targetR: r.target_r as number,
    regime: (r.regime as string) ?? null,
    session: (r.session as string) ?? null,
    features: parseJson<Features>(r.features as string, {}),
    plan: parseJson<ManagementPlan>(r.plan as string, {}),
    jev: parseJson<unknown>(r.jev as string, null),
    jevP: (r.jev_p as number) ?? null,
    jevQuality: (r.jev_quality as number) ?? null,
    pCal: (r.p_cal as number) ?? null,
    expectedR: (r.expected_r as number) ?? null,
    gatePass: r.gate_pass === null || r.gate_pass === undefined ? null : r.gate_pass === 1,
    context: (r.context as string) ?? null,
    llm: parseJson<unknown>(r.llm as string, null),
    llmDecision: (r.llm_decision as string) ?? null,
    llmConfidence: (r.llm_confidence as number) ?? null,
    thesis: (r.thesis as string) ?? null,
    stage: r.stage as CandidateStage,
    action: r.action as CandidateAction,
    reason: (r.reason as string) ?? null,
    riskCheck: (r.risk_check as string) ?? null,
    qtyWanted: (r.qty_wanted as number) ?? null,
    qtyAllowed: (r.qty_allowed as number) ?? null,
    tradeId: (r.trade_id as number) ?? null,
    outcome: (r.outcome as Outcome) ?? null,
    outcomeR: (r.outcome_r as number) ?? null,
    outcomeT: (r.outcome_t as number) ?? null,
    maeR: (r.mae_r as number) ?? null,
    mfeR: (r.mfe_r as number) ?? null,
    barsHeld: (r.bars_held as number) ?? null,
  };
}

function tradeFromRow(r: Row): TradeRow {
  return {
    id: r.id as number,
    candidateId: (r.candidate_id as number) ?? null,
    mode: r.mode as TradingMode,
    symbol: r.symbol as string,
    contractId: (r.contract_id as string) ?? null,
    vehicle: (r.vehicle as string) ?? null,
    strategyId: r.strategy_id as string,
    strategyName: r.strategy_name as string,
    side: r.side as Side,
    qty: r.qty as number,
    entryT: r.entry_t as number,
    entryPrice: r.entry_price as number,
    initialStop: r.initial_stop as number,
    stopPrice: r.stop_price as number,
    targetPrice: r.target_price as number,
    exitT: (r.exit_t as number) ?? null,
    exitPrice: (r.exit_price as number) ?? null,
    exitReason: (r.exit_reason as ExitReason) ?? null,
    pnl: (r.pnl as number) ?? null,
    fees: (r.fees as number) ?? null,
    rMultiple: (r.r_multiple as number) ?? null,
    maeR: (r.mae_r as number) ?? null,
    mfeR: (r.mfe_r as number) ?? null,
    status: r.status as "open" | "closed",
    thesis: (r.thesis as string) ?? null,
    plan: parseJson<ManagementPlan>(r.plan as string, {}),
    reflection: (r.reflection as string) ?? null,
    regime: (r.regime as string) ?? null,
    session: (r.session as string) ?? null,
    tradingDay: r.trading_day as string,
    lessonsUsed: parseJson<number[]>(r.lessons_used as string, []),
    brokerRefs: parseJson<Record<string, unknown>>(r.broker_refs as string, {}),
  };
}

export interface NewTrade {
  candidateId: number | null;
  mode: TradingMode;
  symbol: string;
  contractId: string | null;
  /** The instrument the order went in when not `symbol`: a mini for a micro's signal */
  vehicle?: string | null;
  strategyId: string;
  strategyName: string;
  side: Side;
  qty: number;
  entryT: number;
  entryPrice: number;
  initialStop: number;
  targetPrice: number;
  thesis: string | null;
  plan: ManagementPlan;
  regime: string | null;
  session: string | null;
  lessonsUsed: number[];
  brokerRefs: Record<string, unknown>;
}

/** A Topstep account the engine has been pointed at. */
export interface AccountRecord {
  key: string;
  brokerId: string;
  name: string;
  settings: AccountSettings;
  firstSeen: number;
  lastUsed: number;
}

/** What is known about one account. Anything absent is read from its name. */
export interface AccountSettings {
  type?: "combine" | "xfa" | "practice";
  size?: number;
  payoutPath?: "standard" | "consistency";
  payoutCapDoubled?: boolean;
  dailyLossLimit?: boolean;
  /** The Maximum Loss Limit level shown on the TopstepX dashboard */
  lossFloor?: number;
}

/**
 * One step in a market's chain of contracts: from `t` on, `to` stands for
 * the market, and its prices sit `offset` above the contract before it.
 * A market's first row has no `from` and no offset.
 */
export interface RollRow {
  t: number;
  from: string | null;
  to: string;
  /** Added to the older contract's prices to meet the newer's */
  offset: number;
  /** Multiplied instead, when known; see Roll.ratio in src/market/continuous.ts */
  ratio?: number | null;
}

/**
 * How older stretches are brought to the current contract's prices: in
 * proportion, which no run of rolls can carry through zero, or by the sum
 * of the offsets, which keeps point moves exactly as traded. The default
 * is proportion wherever every roll of the market carries a ratio.
 */
export type RollAdjust = "ratio" | "absolute";

/** A stretch of a market's history read from one contract; see Journal.segments */
export interface MarketSegment {
  contract: string;
  from: number;
  /** Exclusive */
  to: number;
  /** Added to every price, to meet the current contract */
  shift: number;
  /** Multiplied instead; null when a roll in between has no ratio */
  scale: number | null;
}

/**
 * A roll's ratio, or 1 where the two contracts never traded side by side
 * and the offset is nothing either: nothing is known, so nothing is changed.
 */
function ratioOf(r: RollRow): number | null {
  if (typeof r.ratio === "number" && r.ratio > 0) return r.ratio;
  return r.offset === 0 ? 1 : null;
}

function adjustBars(bars: Bar[], shift: number, scale: number | null, adjust: RollAdjust, tickSize: number): Bar[] {
  const proportional = adjust === "ratio" && scale !== null;
  if (proportional ? scale === 1 : shift === 0) return bars;
  const round = (x: number) =>
    tickSize > 0 ? Number((Math.round(x / tickSize) * tickSize).toFixed(10)) : Number(x.toFixed(10));
  const move = proportional ? (x: number) => round(x * (scale as number)) : (x: number) => round(x + shift);
  return bars.map((b) => ({ ...b, o: move(b.o), h: move(b.h), l: move(b.l), c: move(b.c) }));
}

export class Journal {
  constructor(
    readonly db: Db,
    private clock: Clock
  ) {}

  /** The account that trades, equity and daily results are recorded against. */
  get account(): string {
    return accountScope(this.db).account;
  }

  set account(key: string) {
    accountScope(this.db).account = key;
  }

  // -- accounts -------------------------------------------------------------

  touchAccount(key: string, brokerId: string, name: string): AccountRecord {
    const now = this.clock.now();
    this.db
      .query(
        `INSERT INTO accounts (key, broker_id, name, first_seen, last_used) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET name = excluded.name, last_used = excluded.last_used`
      )
      .run(key, brokerId, name, now, now);
    return this.getAccount(key) as AccountRecord;
  }

  getAccount(key: string): AccountRecord | null {
    const r = this.db.query<Row, [string]>("SELECT * FROM accounts WHERE key = ?").get(key);
    return r
      ? {
          key: r.key as string,
          brokerId: r.broker_id as string,
          name: r.name as string,
          settings: parseJson<AccountSettings>(r.settings as string, {}),
          firstSeen: r.first_seen as number,
          lastUsed: r.last_used as number,
        }
      : null;
  }

  saveAccountSettings(key: string, settings: AccountSettings): void {
    this.db
      .query("UPDATE accounts SET settings = ? WHERE key = ?")
      .run(JSON.stringify(settings), key);
  }

  // -- payouts --------------------------------------------------------------

  insertPayout(p: Omit<PayoutRecord, "id">, account = this.account): number {
    const res = this.db
      .query(
        `INSERT INTO payouts (account, t, trading_day, amount, balance_before, balance_after, source)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(account, p.t, p.day, p.amount, p.balanceBefore, p.balanceAfter, p.source);
    return Number(res.lastInsertRowid);
  }

  payouts(account = this.account): PayoutRecord[] {
    return this.db
      .query<Row, [string]>("SELECT * FROM payouts WHERE account = ? ORDER BY t")
      .all(account)
      .map((r) => ({
        id: r.id as number,
        t: r.t as number,
        day: r.trading_day as string,
        amount: r.amount as number,
        balanceBefore: r.balance_before as number,
        balanceAfter: r.balance_after as number,
        source: r.source as PayoutRecord["source"],
      }));
  }

  /**
   * Results by trading day across every account traded the same way, paper
   * or live, oldest first. What an account's own short record is filled out
   * with when there is too little of it to judge from.
   */
  dayResultsAcross(mode: string): DayResult[] {
    return this.db
      .query<Row, [string]>(
        "SELECT trading_day, pnl, trades FROM daily WHERE account LIKE ? ORDER BY trading_day"
      )
      .all(`${mode}:%`)
      .map((r) => ({
        day: r.trading_day as string,
        pnl: r.pnl as number,
        trades: r.trades as number,
      }));
  }

  /** Results by trading day for an account, oldest first. */
  dayResults(account = this.account): DayResult[] {
    return this.db
      .query<Row, [string]>(
        "SELECT trading_day, pnl, trades FROM daily WHERE account = ? ORDER BY trading_day"
      )
      .all(account)
      .map((r) => ({
        day: r.trading_day as string,
        pnl: r.pnl as number,
        trades: r.trades as number,
      }));
  }

  // -- bars -----------------------------------------------------------------

  upsertBars(symbol: string, tf: Timeframe, bars: Bar[]): number {
    if (bars.length === 0) return 0;
    const stmt = this.db.query(
      `INSERT INTO bars (symbol, tf, t, o, h, l, c, v) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(symbol, tf, t) DO UPDATE SET
         o = excluded.o, h = excluded.h, l = excluded.l, c = excluded.c, v = excluded.v`
    );
    // Flow is written when a bar has it and never erased by one that does not.
    const flow = this.db.query(
      `INSERT INTO flow (symbol, tf, t, buy, sell) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(symbol, tf, t) DO UPDATE SET buy = excluded.buy, sell = excluded.sell`
    );
    const tx = this.db.transaction((rows: Bar[]) => {
      for (const b of rows) {
        stmt.run(symbol, tf, b.t, b.o, b.h, b.l, b.c, b.v);
        if (b.bv !== undefined && b.sv !== undefined) flow.run(symbol, tf, b.t, b.bv, b.sv);
      }
    });
    tx(bars);
    return bars.length;
  }

  /**
   * Remove stored bars, for history that is to be rebuilt. Their order flow
   * stays: it came from the trade stream, which a rebuild cannot recover.
   */
  deleteBars(symbol: string, tf: Timeframe, from = 0, to = Number.MAX_SAFE_INTEGER): number {
    return this.db
      .query("DELETE FROM bars WHERE symbol = ? AND tf = ? AND t >= ? AND t <= ?")
      .run(symbol, tf, from, to).changes;
  }

  getBars(symbol: string, tf: Timeframe, from = 0, to = Number.MAX_SAFE_INTEGER): Bar[] {
    return this.db
      .query<Bar & { buy: number | null; sell: number | null }, [string, string, number, number]>(
        `SELECT b.t, b.o, b.h, b.l, b.c, b.v, f.buy, f.sell FROM bars b
         LEFT JOIN flow f ON f.symbol = b.symbol AND f.tf = b.tf AND f.t = b.t
         WHERE b.symbol = ? AND b.tf = ? AND b.t >= ? AND b.t <= ? ORDER BY b.t`
      )
      .all(symbol, tf, from, to)
      .map(({ buy, sell, ...bar }) => (buy === null || sell === null ? bar : { ...bar, bv: buy, sv: sell }));
  }

  /**
   * Trading days on which five-minute bars carry order flow, in any market,
   * and when the first was. Days are counted from the 17:00 CT open, give or
   * take the hour daylight saving moves it.
   */
  flowDays(): { days: number; since: number | null } {
    const row = this.db
      .query<{ days: number; since: number | null }, []>(
        "SELECT COUNT(DISTINCT CAST((t + 25200000) / 86400000 AS INTEGER)) AS days, MIN(t) AS since FROM flow WHERE tf = '5m'"
      )
      .get();
    return { days: row?.days ?? 0, since: row?.since ?? null };
  }

  /** How many bars of a market carry order flow, and since when. */
  flowCoverage(symbol: string, tf: Timeframe): { bars: number; since: number | null } {
    const row = this.db
      .query<{ n: number; since: number | null }, [string, string]>(
        "SELECT COUNT(*) AS n, MIN(t) AS since FROM flow WHERE symbol = ? AND tf = ?"
      )
      .get(symbol, tf);
    return { bars: row?.n ?? 0, since: row?.since ?? null };
  }

  /** The most recent `limit` bars, oldest first. */
  lastBars(symbol: string, tf: Timeframe, limit: number): Bar[] {
    return this.db
      .query<Bar, [string, string, number]>(
        "SELECT t, o, h, l, c, v FROM bars WHERE symbol = ? AND tf = ? ORDER BY t DESC LIMIT ?"
      )
      .all(symbol, tf, limit)
      .reverse();
  }

  firstBarTime(symbol: string, tf: Timeframe): number | null {
    const row = this.db
      .query<{ t: number | null }, [string, string]>(
        "SELECT MIN(t) AS t FROM bars WHERE symbol = ? AND tf = ?"
      )
      .get(symbol, tf);
    return row?.t ?? null;
  }

  lastBarTime(symbol: string, tf: Timeframe): number | null {
    const row = this.db
      .query<{ t: number | null }, [string, string]>(
        "SELECT MAX(t) AS t FROM bars WHERE symbol = ? AND tf = ?"
      )
      .get(symbol, tf);
    return row?.t ?? null;
  }

  // -- markets: the contracts that traded each, and the rolls between -----

  /** A market's roll history, oldest first. The first row has no `from`. */
  rolls(market: string): RollRow[] {
    return this.db
      .query<{ t: number; from_contract: string | null; to_contract: string; offset: number; ratio: number | null }, [string]>(
        "SELECT t, from_contract, to_contract, offset, ratio FROM rolls WHERE market = ? ORDER BY t"
      )
      .all(market)
      .map((r) => ({ t: r.t, from: r.from_contract, to: r.to_contract, offset: r.offset, ratio: r.ratio }));
  }

  /** Replace a market's whole roll history. */
  setRolls(market: string, rows: RollRow[]): void {
    const insert = this.db.query(
      "INSERT INTO rolls (market, t, from_contract, to_contract, offset, ratio) VALUES (?, ?, ?, ?, ?, ?)"
    );
    this.db.transaction(() => {
      this.db.query("DELETE FROM rolls WHERE market = ?").run(market);
      for (const r of rows) insert.run(market, r.t, r.from, r.to, r.offset, r.ratio ?? null);
    })();
  }

  addRoll(market: string, row: RollRow): void {
    this.db
      .query(
        `INSERT INTO rolls (market, t, from_contract, to_contract, offset, ratio) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(market, t) DO UPDATE SET
           from_contract = excluded.from_contract, to_contract = excluded.to_contract,
           offset = excluded.offset, ratio = excluded.ratio`
      )
      .run(market, row.t, row.from, row.to, row.offset, row.ratio ?? null);
  }

  /**
   * How a market's older stretches are read: in proportion when every roll
   * carries a ratio, otherwise by the offsets. A roll recorded before
   * ratios were kept, or where the contracts never traded together, leaves
   * the market on offsets until `bun run import-history --rebuild`.
   */
  adjustmentFor(market: string): RollAdjust {
    const rows = this.rolls(market);
    return rows.slice(1).every((r) => ratioOf(r) !== null) ? "ratio" : "absolute";
  }

  /** The contract that stands for the market now, or null when nothing is known. */
  currentContract(market: string): string | null {
    const rows = this.rolls(market);
    return rows.length ? (rows[rows.length - 1] as RollRow).to : null;
  }

  /**
   * The stretches of a market's history, oldest first: which contract's bars
   * each is read from and by how much they are shifted to meet the current
   * contract's prices. `to` is exclusive; the last stretch has no end.
   */
  segments(market: string): MarketSegment[] {
    const rows = this.rolls(market);
    const out: MarketSegment[] = [];
    let shift = 0;
    let scale: number | null = 1;
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i] as RollRow;
      out.unshift({
        contract: r.to,
        from: r.t,
        to: rows[i + 1]?.t ?? Number.MAX_SAFE_INTEGER,
        shift,
        scale,
      });
      // Every stretch before this roll is moved by it as well.
      shift += r.offset;
      const ratio = ratioOf(r);
      scale = scale !== null && ratio !== null ? scale * ratio : null;
    }
    return out;
  }

  /** The contracts stored for a market, by their storage keys, newest first. */
  contractsOf(market: string): string[] {
    // One index seek per contract: the next name after the last, for as long
    // as it begins with the market's. Asking for every distinct name would
    // read the whole table, which holds years of minute bars.
    const from = this.db.query<{ s: string | null }, [string]>("SELECT MIN(symbol) AS s FROM bars WHERE symbol >= ?");
    const after = this.db.query<{ s: string | null }, [string]>("SELECT MIN(symbol) AS s FROM bars WHERE symbol > ?");
    const keys: string[] = [];
    for (let s = from.get(market)?.s ?? null; s !== null && s.startsWith(market); s = after.get(s)?.s ?? null) {
      if (parseContractKey(s)?.market === market) keys.push(s);
    }
    return newestFirst(keys);
  }

  /**
   * A market's history as one series, oldest first: each stretch read from
   * the contract that traded it, shifted to the current contract's prices
   * and rounded to the tick.
   */
  series(
    market: string,
    tf: Timeframe,
    from = 0,
    to = Number.MAX_SAFE_INTEGER,
    tickSize = 0,
    adjust: RollAdjust = this.adjustmentFor(market)
  ): Bar[] {
    const out: Bar[] = [];
    for (const s of this.segments(market)) {
      if (s.to <= from || s.from > to) continue;
      const bars = this.getBars(s.contract, tf, Math.max(from, s.from), Math.min(to, s.to - 1));
      out.push(...adjustBars(bars, s.shift, s.scale, adjust, tickSize));
    }
    return out;
  }

  /** The most recent `limit` bars of a market's series, oldest first. */
  lastSeries(
    market: string,
    tf: Timeframe,
    limit: number,
    tickSize = 0,
    adjust: RollAdjust = this.adjustmentFor(market)
  ): Bar[] {
    const out: Bar[] = [];
    const segments = this.segments(market);
    for (let i = segments.length - 1; i >= 0 && out.length < limit; i--) {
      const s = segments[i] as MarketSegment;
      const bars = this.db
        .query<Bar, [string, string, number, number, number]>(
          "SELECT t, o, h, l, c, v FROM bars WHERE symbol = ? AND tf = ? AND t >= ? AND t < ? ORDER BY t DESC LIMIT ?"
        )
        .all(s.contract, tf, s.from, s.to, limit - out.length)
        .reverse();
      out.unshift(...adjustBars(bars, s.shift, s.scale, adjust, tickSize));
    }
    return out;
  }

  /** How many bars the market's series holds between `from` and `to`. */
  seriesBarCount(market: string, tf: Timeframe, from = 0, to = Number.MAX_SAFE_INTEGER): number {
    let n = 0;
    for (const s of this.segments(market)) {
      if (s.to <= from || s.from > to) continue;
      const row = this.db
        .query<{ n: number }, [string, string, number, number]>(
          "SELECT COUNT(*) AS n FROM bars WHERE symbol = ? AND tf = ? AND t >= ? AND t <= ?"
        )
        .get(s.contract, tf, Math.max(from, s.from), Math.min(to, s.to - 1));
      n += row?.n ?? 0;
    }
    return n;
  }

  /** When the market's series begins, or null when nothing is stored. */
  seriesFirstTime(market: string, tf: Timeframe): number | null {
    for (const s of this.segments(market)) {
      const row = this.db
        .query<{ t: number | null }, [string, string, number, number]>(
          "SELECT MIN(t) AS t FROM bars WHERE symbol = ? AND tf = ? AND t >= ? AND t < ?"
        )
        .get(s.contract, tf, s.from, s.to);
      if (row?.t != null) return row.t;
    }
    return null;
  }

  /** The newest bar of the market's series, or null when nothing is stored. */
  seriesLastTime(market: string, tf: Timeframe): number | null {
    const segments = this.segments(market);
    for (let i = segments.length - 1; i >= 0; i--) {
      const s = segments[i] as MarketSegment;
      const row = this.db
        .query<{ t: number | null }, [string, string, number, number]>(
          "SELECT MAX(t) AS t FROM bars WHERE symbol = ? AND tf = ? AND t >= ? AND t < ?"
        )
        .get(s.contract, tf, s.from, s.to);
      if (row?.t != null) return row.t;
    }
    return null;
  }

  // -- strategies -----------------------------------------------------------

  upsertStrategy(rec: {
    spec: StrategySpec;
    status: StrategyStatus;
    origin: StrategyOrigin;
    model?: string | null;
    parentId?: string | null;
    backtest?: unknown;
    notes?: string | null;
  }): void {
    const now = this.clock.now();
    this.db
      .query(
        `INSERT INTO strategies (id, name, status, origin, model, parent_id, spec, backtest, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, status = excluded.status, spec = excluded.spec,
           backtest = COALESCE(excluded.backtest, strategies.backtest),
           notes = COALESCE(excluded.notes, strategies.notes),
           updated_at = excluded.updated_at`
      )
      .run(
        rec.spec.id,
        rec.spec.name,
        rec.status,
        rec.origin,
        rec.model ?? null,
        rec.parentId ?? null,
        JSON.stringify(rec.spec),
        rec.backtest === undefined ? null : JSON.stringify(rec.backtest),
        rec.notes ?? null,
        now,
        now
      );
  }

  private strategyFromRow(r: Row): StrategyRecord {
    return {
      id: r.id as string,
      name: r.name as string,
      status: r.status as StrategyStatus,
      origin: r.origin as StrategyOrigin,
      model: (r.model as string) ?? null,
      parentId: (r.parent_id as string) ?? null,
      spec: parseJson<StrategySpec>(r.spec as string, {} as StrategySpec),
      backtest: parseJson<unknown>(r.backtest as string, null),
      notes: (r.notes as string) ?? null,
      createdAt: r.created_at as number,
      updatedAt: r.updated_at as number,
    };
  }

  getStrategy(id: string): StrategyRecord | null {
    const row = this.db
      .query<Row, [string]>("SELECT * FROM strategies WHERE id = ?")
      .get(id);
    return row ? this.strategyFromRow(row) : null;
  }

  listStrategies(statuses?: StrategyStatus[]): StrategyRecord[] {
    const rows = this.db
      .query<Row, []>("SELECT * FROM strategies ORDER BY created_at")
      .all();
    const all = rows.map((r) => this.strategyFromRow(r));
    return statuses ? all.filter((s) => statuses.includes(s.status)) : all;
  }

  setStrategyStatus(id: string, status: StrategyStatus, notes?: string): void {
    this.db
      .query(
        "UPDATE strategies SET status = ?, notes = COALESCE(?, notes), updated_at = ? WHERE id = ?"
      )
      .run(status, notes ?? null, this.clock.now(), id);
  }

  setStrategyBacktest(id: string, backtest: unknown): void {
    this.db
      .query("UPDATE strategies SET backtest = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(backtest), this.clock.now(), id);
  }

  // -- candidates -----------------------------------------------------------

  insertCandidate(
    c: Candidate,
    init: { stage: CandidateStage; action: CandidateAction; reason?: string | null }
  ): number {
    const res = this.db
      .query(
        `INSERT INTO candidates
          (t, trading_day, symbol, strategy_id, strategy_name, side, entry, stop, target,
           risk_ticks, target_r, regime, session, features, plan, stage, action, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        c.t,
        tradingDay(c.t),
        c.symbol,
        c.strategyId,
        c.strategyName,
        c.side,
        c.entry,
        c.stop,
        c.target,
        c.riskTicks,
        c.targetR,
        c.regime,
        c.session,
        JSON.stringify(c.features),
        JSON.stringify(c.plan),
        init.stage,
        init.action,
        init.reason ?? null
      );
    return Number(res.lastInsertRowid);
  }

  private patch(
    table: string,
    columns: Record<string, string>,
    id: number,
    patch: Record<string, unknown>
  ): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const column = columns[key];
      if (!column || value === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(toSql(value, key));
    }
    if (sets.length === 0) return;
    values.push(id);
    this.db.query(`UPDATE ${table} SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }

  updateCandidate(id: number, patch: Partial<CandidateRow>): void {
    this.patch("candidates", CANDIDATE_COLUMNS, id, patch);
  }

  getCandidate(id: number): CandidateRow | null {
    const row = this.db
      .query<Row, [number]>("SELECT * FROM candidates WHERE id = ?")
      .get(id);
    return row ? candidateFromRow(row) : null;
  }

  recentCandidates(limit: number): CandidateRow[] {
    return this.db
      .query<Row, [number]>("SELECT * FROM candidates ORDER BY id DESC LIMIT ?")
      .all(limit)
      .map(candidateFromRow);
  }

  /** Candidates whose hypothetical outcome is not yet known. */
  unresolvedCandidates(since: number): CandidateRow[] {
    return this.db
      .query<Row, [number]>(
        "SELECT * FROM candidates WHERE outcome IS NULL AND t >= ? ORDER BY t"
      )
      .all(since)
      .map(candidateFromRow);
  }

  expireCandidatesBefore(t: number): number {
    const res = this.db
      .query(
        "UPDATE candidates SET outcome = 'expired' WHERE outcome IS NULL AND t < ?"
      )
      .run(t);
    return res.changes;
  }

  /** Candidates with a known win/loss result, newest first. */
  labeledCandidates(filter: {
    strategyId?: string;
    symbol?: string;
    requireJev?: boolean;
    limit: number;
  }): CandidateRow[] {
    const where = ["outcome IN ('win', 'loss', 'timeout')"];
    const params: (string | number)[] = [];
    if (filter.strategyId) {
      where.push("strategy_id = ?");
      params.push(filter.strategyId);
    }
    if (filter.symbol) {
      where.push("symbol = ?");
      params.push(filter.symbol);
    }
    if (filter.requireJev) where.push("jev_p IS NOT NULL");
    params.push(filter.limit);
    return this.db
      .query<Row, (string | number)[]>(
        `SELECT * FROM candidates WHERE ${where.join(" AND ")} ORDER BY t DESC LIMIT ?`
      )
      .all(...params)
      .map(candidateFromRow);
  }

  /**
   * What the account's own limits turned away: opportunities the classifier
   * passed, that were refused for want of room, with their outcomes. When
   * `takenBy` is given, only those that model would have taken.
   */
  turnedAway(
    since: number,
    checks: readonly string[],
    takenBy: string | null
  ): { check: string; n: number; sumR: number; sumR2: number }[] {
    if (checks.length === 0) return [];
    const marks = checks.map(() => "?").join(", ");
    const join = takenBy
      ? `JOIN model_decisions d ON d.case_kind = 'live' AND d.role = 'entry' AND d.case_id = c.id
             AND d.model = ? AND d.decision = 'take'`
      : "";
    return this.db
      .query<{ check: string; n: number; sumR: number; sumR2: number }, (string | number)[]>(
        `SELECT c.risk_check AS "check", COUNT(*) AS n,
                SUM(c.outcome_r) AS sumR, SUM(c.outcome_r * c.outcome_r) AS sumR2
         FROM candidates c ${join}
         WHERE c.t >= ? AND c.gate_pass = 1 AND c.action != 'traded'
           AND c.risk_check IN (${marks}) AND c.outcome_r IS NOT NULL
           AND c.outcome IN ('win', 'loss', 'timeout')
         GROUP BY c.risk_check ORDER BY n DESC`
      )
      .all(...(takenBy ? [takenBy] : []), since, ...checks);
  }

  /** How often the account's limits cut the size of trades that were taken. */
  sizeCuts(since: number): { trades: number; cut: number; wanted: number; allowed: number } {
    const r = this.db
      .query<{ trades: number; cut: number; wanted: number; allowed: number }, [number]>(
        `SELECT COUNT(*) AS trades,
                SUM(CASE WHEN qty_wanted > qty_allowed THEN 1 ELSE 0 END) AS cut,
                COALESCE(SUM(qty_wanted), 0) AS wanted, COALESCE(SUM(qty_allowed), 0) AS allowed
         FROM candidates WHERE t >= ? AND action = 'traded' AND qty_wanted IS NOT NULL`
      )
      .get(since);
    return r ?? { trades: 0, cut: 0, wanted: 0, allowed: 0 };
  }

  /** Hypothetical results per strategy over the most recent outcomes. */
  shadowStats(strategyId: string, limit = 200): { n: number; wins: number; sumR: number } {
    const rows = this.db
      .query<{ outcome_r: number }, [string, number]>(
        `SELECT outcome_r FROM candidates
         WHERE strategy_id = ? AND outcome IN ('win', 'loss', 'timeout') AND outcome_r IS NOT NULL
         ORDER BY t DESC LIMIT ?`
      )
      .all(strategyId, limit);
    return {
      n: rows.length,
      wins: rows.filter((r) => r.outcome_r > 0).length,
      sumR: rows.reduce((a, r) => a + r.outcome_r, 0),
    };
  }

  /** Hypothetical results per strategy, summed by trading day, the most recent days first. */
  forwardDays(strategyId: string, limitDays = 60): { day: string; n: number; sumR: number }[] {
    return this.db
      .query<{ day: string; n: number; sumR: number }, [string, number]>(
        `SELECT trading_day AS day, COUNT(*) AS n, SUM(outcome_r) AS sumR FROM candidates
         WHERE strategy_id = ? AND outcome IN ('win', 'loss', 'timeout') AND outcome_r IS NOT NULL
         GROUP BY trading_day ORDER BY trading_day DESC LIMIT ?`
      )
      .all(strategyId, limitDays);
  }

  // -- trades ---------------------------------------------------------------

  insertTrade(t: NewTrade): number {
    const res = this.db
      .query(
        `INSERT INTO trades
          (candidate_id, mode, symbol, contract_id, vehicle, strategy_id, strategy_name, side, qty,
           entry_t, entry_price, initial_stop, stop_price, target_price, status, thesis, plan,
           regime, session, trading_day, lessons_used, broker_refs, account)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        t.candidateId,
        t.mode,
        t.symbol,
        t.contractId,
        t.vehicle ?? null,
        t.strategyId,
        t.strategyName,
        t.side,
        t.qty,
        t.entryT,
        t.entryPrice,
        t.initialStop,
        t.initialStop,
        t.targetPrice,
        t.thesis,
        JSON.stringify(t.plan),
        t.regime,
        t.session,
        tradingDay(t.entryT),
        JSON.stringify(t.lessonsUsed),
        JSON.stringify(t.brokerRefs),
        this.account
      );
    return Number(res.lastInsertRowid);
  }

  updateTrade(id: number, patch: Partial<TradeRow>): void {
    this.patch("trades", TRADE_COLUMNS, id, patch);
  }

  getTrade(id: number): TradeRow | null {
    const row = this.db.query<Row, [number]>("SELECT * FROM trades WHERE id = ?").get(id);
    return row ? tradeFromRow(row) : null;
  }

  /** Open trades on the account in use. Those of another account are not this engine's to manage. */
  openTrades(mode?: TradingMode): TradeRow[] {
    const rows = this.db
      .query<Row, [string]>(
        "SELECT * FROM trades WHERE status = 'open' AND account = ? ORDER BY entry_t"
      )
      .all(this.account)
      .map(tradeFromRow);
    return mode ? rows.filter((t) => t.mode === mode) : rows;
  }

  /** Pass `account` to see one account's trades; leave it out for all of them. */
  recentTrades(limit: number, mode?: TradingMode, account?: string): TradeRow[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (mode) {
      where.push("mode = ?");
      params.push(mode);
    }
    if (account !== undefined) {
      where.push("account = ?");
      params.push(account);
    }
    params.push(limit);
    return this.db
      .query<Row, (string | number)[]>(
        `SELECT * FROM trades ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY entry_t DESC LIMIT ?`
      )
      .all(...params)
      .map(tradeFromRow);
  }

  closedTrades(filter: {
    mode?: TradingMode;
    strategyId?: string;
    since?: number;
    /** One account's trades. Left out, a strategy is judged on all of them. */
    account?: string;
  }): TradeRow[] {
    const where = ["status = 'closed'"];
    const params: (string | number)[] = [];
    if (filter.mode) {
      where.push("mode = ?");
      params.push(filter.mode);
    }
    if (filter.account !== undefined) {
      where.push("account = ?");
      params.push(filter.account);
    }
    if (filter.strategyId) {
      where.push("strategy_id = ?");
      params.push(filter.strategyId);
    }
    if (filter.since !== undefined) {
      where.push("entry_t >= ?");
      params.push(filter.since);
    }
    return this.db
      .query<Row, (string | number)[]>(
        `SELECT * FROM trades WHERE ${where.join(" AND ")} ORDER BY exit_t`
      )
      .all(...params)
      .map(tradeFromRow);
  }

  // -- equity ---------------------------------------------------------------

  insertEquity(p: EquityPoint): void {
    this.db
      .query(
        `INSERT INTO equity (t, balance, equity, unrealized, day_pnl, loss_floor, account)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(t) DO UPDATE SET
           balance = excluded.balance, equity = excluded.equity,
           unrealized = excluded.unrealized, day_pnl = excluded.day_pnl,
           loss_floor = excluded.loss_floor, account = excluded.account`
      )
      .run(p.t, p.balance, p.equity, p.unrealized, p.dayPnl, p.lossFloor, this.account);
  }

  equitySeries(since: number, maxPoints = 1500, account = this.account): EquityPoint[] {
    const rows = this.db
      .query<Row, [number, string]>(
        "SELECT * FROM equity WHERE t >= ? AND account = ? ORDER BY t"
      )
      .all(since, account)
      .map((r) => ({
        t: r.t as number,
        balance: r.balance as number,
        equity: r.equity as number,
        unrealized: r.unrealized as number,
        dayPnl: r.day_pnl as number,
        lossFloor: r.loss_floor as number,
      }));
    if (rows.length <= maxPoints) return rows;
    const step = Math.ceil(rows.length / maxPoints);
    const thinned = rows.filter((_, i) => i % step === 0);
    const last = rows[rows.length - 1] as EquityPoint;
    if (thinned[thinned.length - 1] !== last) thinned.push(last);
    return thinned;
  }

  // -- daily ----------------------------------------------------------------

  upsertDaily(day: string, patch: {
    startBalance?: number;
    endBalance?: number;
    pnl?: number;
    trades?: number;
    wins?: number;
    fees?: number;
    lossFloor?: number;
    briefing?: string;
    review?: string;
  }): void {
    this.db
      .query(
        "INSERT INTO daily (account, trading_day, start_balance) VALUES (?, ?, ?) ON CONFLICT(account, trading_day) DO NOTHING"
      )
      .run(this.account, day, patch.startBalance ?? 0);
    const map: Record<string, string> = {
      endBalance: "end_balance",
      pnl: "pnl",
      trades: "trades",
      wins: "wins",
      fees: "fees",
      lossFloor: "loss_floor",
      briefing: "briefing",
      review: "review",
    };
    const sets: string[] = [];
    const values: (string | number)[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const column = map[key];
      if (!column || value === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(value as string | number);
    }
    if (sets.length === 0) return;
    values.push(this.account, day);
    this.db
      .query(`UPDATE daily SET ${sets.join(", ")} WHERE account = ? AND trading_day = ?`)
      .run(...values);
  }

  dailyRows(limit: number, account = this.account): Row[] {
    return this.db
      .query<Row, [string, number]>(
        "SELECT * FROM daily WHERE account = ? ORDER BY trading_day DESC LIMIT ?"
      )
      .all(account, limit);
  }

  getDaily(day: string): Row | null {
    return (
      this.db
        .query<Row, [string, string]>(
          "SELECT * FROM daily WHERE account = ? AND trading_day = ?"
        )
        .get(this.account, day) ?? null
    );
  }

  // -- experiments ----------------------------------------------------------

  insertExperiment(e: Omit<ExperimentRow, "id" | "t">): number {
    const res = this.db
      .query(
        `INSERT INTO experiments (t, strategy_id, strategy_name, origin, model, symbol, in_sample, out_sample, verdict, stage, spec_key, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        this.clock.now(),
        e.strategyId,
        e.strategyName,
        e.origin,
        e.model ?? null,
        e.symbol,
        JSON.stringify(e.inSample),
        JSON.stringify(e.outSample),
        e.verdict,
        e.stage ?? null,
        e.specKey ?? null,
        e.notes
      );
    return Number(res.lastInsertRowid);
  }

  recentExperiments(limit: number): ExperimentRow[] {
    return this.db
      .query<Row, [number]>("SELECT * FROM experiments ORDER BY id DESC LIMIT ?")
      .all(limit)
      .map(experimentFromRow);
  }

  /** The most recent experiments that stopped at one of these stages. */
  experimentsAt(stages: readonly string[], limit: number): ExperimentRow[] {
    if (stages.length === 0) return [];
    const marks = stages.map(() => "?").join(", ");
    return this.db
      .query<Row, (string | number)[]>(
        `SELECT * FROM experiments WHERE stage IN (${marks}) ORDER BY id DESC LIMIT ?`
      )
      .all(...stages, limit)
      .map(experimentFromRow);
  }

  /** One idea's result on the real prices and on the same prices scrambled. */
  insertNoiseTest(n: { specKey: string; realT: number; noiseT: number; realStage: string; noiseStage: string }): void {
    this.db
      .query("INSERT INTO noise_tests (t, spec_key, real_t, noise_t, real_stage, noise_stage) VALUES (?, ?, ?, ?, ?, ?)")
      .run(this.clock.now(), n.specKey, n.realT, n.noiseT, n.realStage, n.noiseStage);
  }

  noiseTests(since = 0): { realT: number; noiseT: number; realStage: string; noiseStage: string }[] {
    return this.db
      .query<{ realT: number; noiseT: number; realStage: string; noiseStage: string }, [number]>(
        "SELECT real_t AS realT, noise_t AS noiseT, real_stage AS realStage, noise_stage AS noiseStage FROM noise_tests WHERE t >= ? ORDER BY id"
      )
      .all(since);
  }

  /** Every graded opportunity the classifier decided on, live and replayed. */
  gateCases(): { pass: boolean; r: number }[] {
    return this.db
      .query<{ pass: number; r: number }, []>(
        `SELECT gate_pass AS pass, outcome_r AS r FROM candidates
           WHERE gate_pass IS NOT NULL AND outcome IN ('win', 'loss', 'timeout') AND outcome_r IS NOT NULL
         UNION ALL
         SELECT gate_pass AS pass, outcome_r AS r FROM history_cases WHERE gate_pass IS NOT NULL`
      )
      .all()
      .map((row) => ({ pass: row.pass === 1, r: row.r }));
  }

  /** Each trading day the engine saw an opportunity, with when it saw the first. */
  tradingDays(): { day: string; firstT: number }[] {
    return this.db
      .query<{ day: string; firstT: number }, []>(
        "SELECT trading_day AS day, MIN(t) AS firstT FROM candidates GROUP BY trading_day ORDER BY trading_day"
      )
      .all();
  }

  /** Whether the same rules were tested at or after `since`. */
  testedSince(specKey: string, since: number): boolean {
    return (
      this.db
        .query<{ one: number }, [string, number]>("SELECT 1 AS one FROM experiments WHERE spec_key = ? AND t >= ? LIMIT 1")
        .get(specKey, since) != null
    );
  }

  experimentCount(since = 0): number {
    const row = this.db
      .query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM experiments WHERE t >= ?")
      .get(since);
    return row?.n ?? 0;
  }

  /** How many experiments stopped at each stage, by where the idea came from. */
  experimentStages(since = 0): { stage: string | null; origin: string; n: number }[] {
    return this.db
      .query<{ stage: string | null; origin: string; n: number }, [number]>(
        "SELECT stage, origin, COUNT(*) AS n FROM experiments WHERE t >= ? GROUP BY stage, origin"
      )
      .all(since);
  }

  /** Variations tested of one idea, and how many passed. See lineageOf in src/learning/lab.ts. */
  variationsOf(lineage: string): { tested: number; passed: number } {
    const row = this.db
      .query<{ tested: number; passed: number | null }, [string, string]>(
        `SELECT COUNT(*) AS tested, SUM(CASE WHEN verdict = 'pass' THEN 1 ELSE 0 END) AS passed
         FROM experiments WHERE substr(strategy_id, 1, length(?)) = ?`
      )
      .get(`${lineage}-v`, `${lineage}-v`);
    return { tested: row?.tested ?? 0, passed: row?.passed ?? 0 };
  }

  /**
   * What the opportunities reaching each step of the pipeline went on to
   * do, live and in the replayed history. The analyst's step on history is
   * the answers of `model`, the one in use.
   */
  stepOutcomes(model: string): {
    live: { found: StepOutcomes; passed: StepOutcomes; taken: StepOutcomes; traded: StepOutcomes };
    history: { found: StepOutcomes; passed: StepOutcomes; taken: StepOutcomes };
  } {
    const cols = (cond: string) =>
      `COALESCE(SUM(CASE WHEN ${cond} THEN 1 ELSE 0 END), 0) AS n,
       COALESCE(SUM(CASE WHEN ${cond} AND outcome_r > 0 THEN 1 ELSE 0 END), 0) AS wins,
       COALESCE(SUM(CASE WHEN ${cond} THEN outcome_r END), 0) AS sumR,
       COALESCE(SUM(CASE WHEN ${cond} THEN outcome_r * outcome_r END), 0) AS sumR2`;
    const one = (sql: string, ...params: string[]): StepOutcomes =>
      this.db.query<StepOutcomes, string[]>(sql).get(...params) ?? { n: 0, wins: 0, sumR: 0, sumR2: 0 };
    const graded = "outcome IN ('win', 'loss', 'timeout') AND outcome_r IS NOT NULL";
    return {
      live: {
        found: one(`SELECT ${cols("1")} FROM candidates WHERE ${graded}`),
        passed: one(`SELECT ${cols("gate_pass = 1")} FROM candidates WHERE ${graded}`),
        taken: one(`SELECT ${cols("llm_decision = 'take'")} FROM candidates WHERE ${graded}`),
        traded: one(`SELECT ${cols("action = 'traded'")} FROM candidates WHERE ${graded}`),
      },
      history: {
        found: one(`SELECT ${cols("1")} FROM history_cases`),
        passed: one(`SELECT ${cols("gate_pass = 1")} FROM history_cases`),
        taken: one(
          `SELECT ${cols("1")} FROM model_decisions
           WHERE role = 'entry' AND case_kind = 'history' AND model = ? AND decision = 'take'
             AND outcome_r IS NOT NULL`,
          model
        ),
      },
    };
  }

  // -- news and calendar ----------------------------------------------------

  /** Returns true when the headline was new. */
  insertNews(n: { id: string; t: number; source: string; title: string; url?: string }): boolean {
    const res = this.db
      .query(
        "INSERT INTO news (id, t, source, title, url) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING"
      )
      .run(n.id, n.t, n.source, n.title, n.url ?? null);
    return res.changes > 0;
  }

  classifyNews(id: string, c: {
    relevance: number;
    impact: number;
    direction: string;
    assets: string[];
  }): void {
    this.db
      .query(
        "UPDATE news SET relevance = ?, impact = ?, direction = ?, assets = ?, classified = 1 WHERE id = ?"
      )
      .run(c.relevance, c.impact, c.direction, JSON.stringify(c.assets), id);
  }

  private newsFromRow(r: Row): NewsRow {
    return {
      id: r.id as string,
      t: r.t as number,
      source: r.source as string,
      title: r.title as string,
      url: (r.url as string) ?? null,
      relevance: (r.relevance as number) ?? null,
      impact: (r.impact as number) ?? null,
      direction: (r.direction as string) ?? null,
      assets: parseJson<string[]>(r.assets as string, []),
      classified: r.classified === 1,
    };
  }

  unclassifiedNews(since: number, limit: number): NewsRow[] {
    return this.db
      .query<Row, [number, number]>(
        "SELECT * FROM news WHERE classified = 0 AND t >= ? ORDER BY t DESC LIMIT ?"
      )
      .all(since, limit)
      .map((r) => this.newsFromRow(r));
  }

  recentNews(since: number, limit: number, minRelevance = 0): NewsRow[] {
    return this.db
      .query<Row, [number, number, number]>(
        `SELECT * FROM news
         WHERE t >= ? AND classified = 1 AND relevance >= ?
         ORDER BY t DESC LIMIT ?`
      )
      .all(since, minRelevance, limit)
      .map((r) => this.newsFromRow(r));
  }

  upsertCalendar(events: CalendarRow[]): void {
    const stmt = this.db.query(
      `INSERT INTO calendar (id, t, title, country, impact, forecast, previous)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         t = excluded.t, impact = excluded.impact,
         forecast = excluded.forecast, previous = excluded.previous`
    );
    const tx = this.db.transaction((rows: CalendarRow[]) => {
      for (const e of rows) {
        stmt.run(e.id, e.t, e.title, e.country, e.impact, e.forecast, e.previous);
      }
    });
    tx(events);
  }

  calendarBetween(from: number, to: number, impact?: string): CalendarRow[] {
    const rows = this.db
      .query<Row, [number, number]>(
        "SELECT * FROM calendar WHERE t >= ? AND t <= ? ORDER BY t"
      )
      .all(from, to)
      .map((r) => ({
        id: r.id as string,
        t: r.t as number,
        title: r.title as string,
        country: r.country as string,
        impact: r.impact as string,
        forecast: (r.forecast as string) ?? null,
        previous: (r.previous as string) ?? null,
      }));
    return impact ? rows.filter((e) => e.impact === impact) : rows;
  }

  // -- events ---------------------------------------------------------------

  recentEvents(limit: number, minLevel: "info" | "warn" | "error" = "info"): Row[] {
    const levels =
      minLevel === "error"
        ? ["error"]
        : minLevel === "warn"
          ? ["warn", "error"]
          : ["info", "warn", "error"];
    const marks = levels.map(() => "?").join(", ");
    return this.db
      .query<Row, (string | number)[]>(
        `SELECT * FROM events WHERE level IN (${marks}) ORDER BY id DESC LIMIT ?`
      )
      .all(...levels, limit);
  }

  pruneEvents(before: number): number {
    return this.db.query("DELETE FROM events WHERE t < ?").run(before).changes;
  }

  // -- AI cost ledger -------------------------------------------------------

  /**
   * The AI cost ledger. Every call is written to it; `scope` narrows what a
   * budget counts, by purpose or by kind of call. Questions asked on the
   * console, the classifier and the trading models each have a budget of
   * their own, so no one of them can spend what another needs.
   */
  ledger(scope: { only?: string; except?: string; kind?: string; exceptKind?: string } = {}): AiLedger {
    const db = this.db;
    let where = "t >= ?";
    const extra: string[] = [];
    if (scope.only !== undefined) {
      where += " AND purpose = ?";
      extra.push(scope.only);
    }
    if (scope.except !== undefined) {
      where += " AND purpose <> ?";
      extra.push(scope.except);
    }
    if (scope.kind !== undefined) {
      where += " AND kind = ?";
      extra.push(scope.kind);
    }
    if (scope.exceptKind !== undefined) {
      where += " AND kind <> ?";
      extra.push(scope.exceptKind);
    }
    return {
      record(call: AiCallRecord): void {
        db.query(
          `INSERT INTO ai_calls (t, kind, model, purpose, input_tokens, output_tokens, cost, latency_ms, ok, error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          call.t,
          call.kind,
          call.model,
          call.purpose,
          call.inputTokens,
          call.outputTokens,
          call.costUsd,
          call.latencyMs,
          call.ok ? 1 : 0,
          call.error ?? null
        );
      },
      spentSince(since: number): number {
        const row = db
          .query<{ s: number | null }, (number | string)[]>(`SELECT SUM(cost) AS s FROM ai_calls WHERE ${where}`)
          .get(since, ...extra);
        return row?.s ?? 0;
      },
    };
  }

  aiBreakdown(since: number): {
    kind: string;
    model: string;
    purpose: string;
    calls: number;
    failures: number;
    inputTokens: number;
    outputTokens: number;
    cost: number;
    avgLatencyMs: number;
  }[] {
    return this.db
      .query<Row, [number]>(
        `SELECT kind, model, purpose,
                COUNT(*) AS calls,
                SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failures,
                SUM(input_tokens) AS input_tokens,
                SUM(output_tokens) AS output_tokens,
                SUM(cost) AS cost,
                AVG(CASE WHEN ok = 1 THEN latency_ms END) AS latency
         FROM ai_calls WHERE t >= ?
         GROUP BY kind, model, purpose
         ORDER BY cost DESC`
      )
      .all(since)
      .map((r) => ({
        kind: r.kind as string,
        model: r.model as string,
        purpose: r.purpose as string,
        calls: r.calls as number,
        failures: r.failures as number,
        inputTokens: (r.input_tokens as number) ?? 0,
        outputTokens: (r.output_tokens as number) ?? 0,
        cost: (r.cost as number) ?? 0,
        avgLatencyMs: Math.round((r.latency as number) ?? 0),
      }));
  }

  aiDailySpend(days: number): { day: string; cost: number; calls: number }[] {
    const since = this.clock.now() - days * 24 * 3_600_000;
    const rows = this.db
      .query<{ t: number; cost: number }, [number]>(
        "SELECT t, cost FROM ai_calls WHERE t >= ? ORDER BY t"
      )
      .all(since);
    const byDay = new Map<string, { cost: number; calls: number }>();
    for (const r of rows) {
      const day = new Date(r.t).toISOString().slice(0, 10);
      const agg = byDay.get(day) ?? { cost: 0, calls: 0 };
      agg.cost += r.cost;
      agg.calls++;
      byDay.set(day, agg);
    }
    return [...byDay.entries()].map(([day, v]) => ({ day, ...v }));
  }
}
