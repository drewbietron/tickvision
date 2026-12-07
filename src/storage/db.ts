/**
 * SQLite persistence (bun:sqlite). One file holds market data, the decision
 * journal, learning state and the AI cost ledger, so the dashboard and the
 * learning loop read the same record the engine wrote.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS bars (
  symbol TEXT NOT NULL, tf TEXT NOT NULL, t INTEGER NOT NULL,
  o REAL NOT NULL, h REAL NOT NULL, l REAL NOT NULL, c REAL NOT NULL, v REAL NOT NULL,
  PRIMARY KEY (symbol, tf, t)
) WITHOUT ROWID;

-- Order flow for a bar, kept apart so rewriting a bar never loses it; see src/market/flow.ts
CREATE TABLE IF NOT EXISTS flow (
  symbol TEXT NOT NULL, tf TEXT NOT NULL, t INTEGER NOT NULL,
  buy REAL NOT NULL, sell REAL NOT NULL,
  PRIMARY KEY (symbol, tf, t)
) WITHOUT ROWID;

-- Which contract stands for each market over time, and the shift that joins
-- each to the next, so a market's history reads as one series across its
-- rolls; see src/market/history.ts. A market's first row has no from_contract.
CREATE TABLE IF NOT EXISTS rolls (
  market TEXT NOT NULL,
  t INTEGER NOT NULL,
  from_contract TEXT,
  to_contract TEXT NOT NULL,
  offset REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (market, t)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  t INTEGER NOT NULL, level TEXT NOT NULL, scope TEXT NOT NULL,
  msg TEXT NOT NULL, data TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_t ON events(t);

CREATE TABLE IF NOT EXISTS strategies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL,           -- candidate | shadow | live | retired
  origin TEXT NOT NULL,           -- seed | mutation | llm
  parent_id TEXT,
  spec TEXT NOT NULL,
  backtest TEXT,
  notes TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  t INTEGER NOT NULL,
  trading_day TEXT NOT NULL,
  symbol TEXT NOT NULL,
  strategy_id TEXT NOT NULL,
  strategy_name TEXT NOT NULL,
  side TEXT NOT NULL,
  entry REAL NOT NULL, stop REAL NOT NULL, target REAL NOT NULL,
  risk_ticks REAL NOT NULL, target_r REAL NOT NULL,
  regime TEXT, session TEXT,
  features TEXT NOT NULL,
  plan TEXT,
  jev TEXT, jev_p REAL, jev_quality REAL, p_cal REAL, expected_r REAL,
  gate_pass INTEGER,              -- 1 when the classifier passed it, 0 when it did not
  llm TEXT, llm_decision TEXT, llm_confidence REAL, thesis TEXT,
  stage TEXT NOT NULL,            -- furthest stage reached: scout | jev | llm | risk | executed
  action TEXT NOT NULL,           -- traded | skipped | shadow
  reason TEXT,
  trade_id INTEGER,
  outcome TEXT,                   -- win | loss | timeout (hypothetical 1-lot result)
  outcome_r REAL, outcome_t INTEGER,
  mae_r REAL, mfe_r REAL, bars_held INTEGER
);
CREATE INDEX IF NOT EXISTS idx_candidates_t ON candidates(t);
CREATE INDEX IF NOT EXISTS idx_candidates_open ON candidates(symbol, outcome);
CREATE INDEX IF NOT EXISTS idx_candidates_strategy ON candidates(strategy_id, t);

CREATE TABLE IF NOT EXISTS trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_id INTEGER,
  mode TEXT NOT NULL,
  symbol TEXT NOT NULL,
  contract_id TEXT,
  strategy_id TEXT NOT NULL,
  strategy_name TEXT NOT NULL,
  side TEXT NOT NULL,
  qty INTEGER NOT NULL,
  entry_t INTEGER NOT NULL,
  entry_price REAL NOT NULL,
  initial_stop REAL NOT NULL,
  stop_price REAL NOT NULL,
  target_price REAL NOT NULL,
  exit_t INTEGER, exit_price REAL, exit_reason TEXT,
  pnl REAL, fees REAL, r_multiple REAL,
  mae_r REAL, mfe_r REAL,
  status TEXT NOT NULL,           -- open | closed
  thesis TEXT, plan TEXT, reflection TEXT,
  regime TEXT, session TEXT, trading_day TEXT NOT NULL,
  lessons_used TEXT,
  broker_refs TEXT
);
CREATE INDEX IF NOT EXISTS idx_trades_status ON trades(status);
CREATE INDEX IF NOT EXISTS idx_trades_day ON trades(trading_day);

CREATE TABLE IF NOT EXISTS equity (
  t INTEGER PRIMARY KEY,
  balance REAL NOT NULL, equity REAL NOT NULL, unrealized REAL NOT NULL,
  day_pnl REAL NOT NULL, loss_floor REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS daily (
  account TEXT NOT NULL DEFAULT '',
  trading_day TEXT NOT NULL,
  start_balance REAL NOT NULL, end_balance REAL,
  pnl REAL NOT NULL DEFAULT 0, trades INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0, fees REAL NOT NULL DEFAULT 0,
  loss_floor REAL, briefing TEXT, review TEXT,
  PRIMARY KEY (account, trading_day)
);

-- The Topstep accounts the engine has been pointed at, and what is known
-- about each. Results are kept apart by account.
CREATE TABLE IF NOT EXISTS accounts (
  key TEXT PRIMARY KEY,            -- e.g. live:1234567, paper:1234567
  broker_id TEXT NOT NULL,
  name TEXT NOT NULL,
  settings TEXT NOT NULL DEFAULT '{}',
  first_seen INTEGER NOT NULL,
  last_used INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS payouts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  t INTEGER NOT NULL,
  trading_day TEXT NOT NULL,
  amount REAL NOT NULL,
  balance_before REAL NOT NULL,
  balance_after REAL NOT NULL,
  source TEXT NOT NULL             -- recorded | detected
);
CREATE INDEX IF NOT EXISTS idx_payouts_account ON payouts(account, t);

CREATE TABLE IF NOT EXISTS arms (
  key TEXT PRIMARY KEY,
  strategy_id TEXT NOT NULL, regime TEXT NOT NULL, session TEXT NOT NULL,
  n REAL NOT NULL, sum_r REAL NOT NULL, sum_r2 REAL NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS lessons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  text TEXT NOT NULL, tags TEXT NOT NULL,
  status TEXT NOT NULL,           -- active | retired
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  sum_r REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ai_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  t INTEGER NOT NULL,
  kind TEXT NOT NULL,             -- jev | llm
  model TEXT NOT NULL,
  purpose TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_ai_calls_t ON ai_calls(t);

CREATE TABLE IF NOT EXISTS news (
  id TEXT PRIMARY KEY,
  t INTEGER NOT NULL, source TEXT NOT NULL, title TEXT NOT NULL, url TEXT,
  relevance REAL, impact REAL, direction TEXT, assets TEXT,
  classified INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_news_t ON news(t);

CREATE TABLE IF NOT EXISTS calendar (
  id TEXT PRIMARY KEY,
  t INTEGER NOT NULL, title TEXT NOT NULL, country TEXT NOT NULL,
  impact TEXT NOT NULL, forecast TEXT, previous TEXT
);
CREATE INDEX IF NOT EXISTS idx_calendar_t ON calendar(t);

-- Opportunities rebuilt from price history, used to grade the AI before and
-- alongside live trading. Kept apart from candidates so that replayed history
-- can never be counted as forward results.
CREATE TABLE IF NOT EXISTS history_cases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  t INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  strategy_id TEXT NOT NULL,
  strategy_name TEXT NOT NULL,
  side TEXT NOT NULL,
  target_r REAL NOT NULL,
  regime TEXT, session TEXT,
  features TEXT NOT NULL,
  outcome TEXT NOT NULL,
  outcome_r REAL NOT NULL,
  outcome_t INTEGER NOT NULL,
  jev_p REAL, jev_quality REAL, gate_pass INTEGER,
  context TEXT,
  UNIQUE (symbol, strategy_id, t)
);
CREATE INDEX IF NOT EXISTS idx_history_cases_t ON history_cases(t);

-- One row per model per question. Every model is asked the same question
-- about the same opportunity and graded on the same outcome.
CREATE TABLE IF NOT EXISTS model_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  t INTEGER NOT NULL,
  role TEXT NOT NULL,             -- entry | review
  model TEXT NOT NULL,
  case_kind TEXT NOT NULL,        -- live | history
  case_id INTEGER NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0, -- successive questions about one case
  decision TEXT NOT NULL,
  confidence REAL,
  detail TEXT,
  baseline_r REAL,                -- review: open result when the question was asked
  cost REAL NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  acted INTEGER NOT NULL DEFAULT 0,
  outcome_r REAL,
  value_r REAL,                   -- what following this decision was worth; null until graded
  graded_at INTEGER,
  UNIQUE (role, model, case_kind, case_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_model_decisions_case ON model_decisions(role, case_kind, case_id);

CREATE TABLE IF NOT EXISTS model_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  t INTEGER NOT NULL,
  role TEXT NOT NULL,
  from_model TEXT,
  to_model TEXT NOT NULL,
  reason TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS experiments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  t INTEGER NOT NULL,
  strategy_id TEXT NOT NULL, strategy_name TEXT NOT NULL,
  origin TEXT NOT NULL, symbol TEXT NOT NULL,
  in_sample TEXT, out_sample TEXT,
  verdict TEXT NOT NULL, notes TEXT
);
CREATE INDEX IF NOT EXISTS idx_experiments_t ON experiments(t);

-- Ideas tested again on the same prices scrambled; see src/market/scramble.ts
CREATE TABLE IF NOT EXISTS noise_tests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  t INTEGER NOT NULL,
  spec_key TEXT NOT NULL,
  real_t REAL NOT NULL, noise_t REAL NOT NULL,
  real_stage TEXT NOT NULL, noise_stage TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_noise_tests_t ON noise_tests(t);
`;

export type Db = Database;

/** Columns added after the first release, applied to databases that predate them. */
const ADDED_COLUMNS: [table: string, column: string, type: string][] = [
  ["candidates", "gate_pass", "INTEGER"],
  ["candidates", "context", "TEXT"],
  ["experiments", "model", "TEXT"],
  ["strategies", "model", "TEXT"],
  ["trades", "account", "TEXT NOT NULL DEFAULT ''"],
  ["equity", "account", "TEXT NOT NULL DEFAULT ''"],
  ["history_cases", "jev_news_risk", "REAL"],
  ["history_cases", "prompt", "TEXT"],
  ["candidates", "risk_check", "TEXT"],
  ["candidates", "qty_wanted", "INTEGER"],
  ["candidates", "qty_allowed", "INTEGER"],
  ["experiments", "stage", "TEXT"],
  ["experiments", "spec_key", "TEXT"],
  // The contract size the order went in, by exchange root: "NQ" or "MNQ" for a trade on NQ
  ["trades", "vehicle", "TEXT"],
  // What the older contract's prices are multiplied by at a roll; see src/market/continuous.ts
  ["rolls", "ratio", "REAL"],
];

/**
 * A market was once kept under the micro that traded it ("MNQ"). It is now
 * kept under the market's own name ("NQ"), with the contract size a trade
 * went in recorded beside it. Rows written before the change are renamed,
 * once.
 */
const MARKET_OF_OLD_SYMBOL: Record<string, string> = {
  MNQ: "NQ", MES: "ES", MYM: "YM", M2K: "RTY", MCL: "CL", MNG: "NG",
  MGC: "GC", SIL: "SI", MHG: "HG", MBT: "BTC", MET: "ETH",
};
const RENAMED_KEY = "markets_as_symbols";

function renameToMarkets(db: Database): void {
  const done = db.query<{ v: string }, [string]>("SELECT v FROM kv WHERE k = ?").get(RENAMED_KEY);
  if (done) return;
  const rename = (name: string): string => MARKET_OF_OLD_SYMBOL[name] ?? name;
  db.transaction(() => {
    // A trade with no vehicle went in the contract it was named for.
    db.exec("UPDATE trades SET vehicle = symbol WHERE vehicle IS NULL");
    for (const [old, market] of Object.entries(MARKET_OF_OLD_SYMBOL)) {
      for (const table of ["trades", "candidates", "history_cases"]) {
        db.run(`UPDATE OR IGNORE ${table} SET symbol = ? WHERE symbol = ?`, [market, old]);
      }
      // A replay case already recorded under the market stands; its double goes.
      db.run("DELETE FROM history_cases WHERE symbol = ?", [old]);
    }
    // An experiment lists the markets it ran on, joined by commas.
    const lists = db.query<{ symbol: string | null }, []>("SELECT DISTINCT symbol FROM experiments").all();
    for (const { symbol } of lists) {
      if (!symbol) continue;
      const renamed = [...new Set(symbol.split(",").map((x) => rename(x.trim())))].join(",");
      if (renamed !== symbol) db.run("UPDATE experiments SET symbol = ? WHERE symbol = ?", [renamed, symbol]);
    }
    // A strategy may name the markets it is confined to.
    const confined = db
      .query<{ id: string; spec: string }, []>("SELECT id, spec FROM strategies WHERE spec LIKE '%\"symbols\"%'")
      .all();
    for (const row of confined) {
      try {
        const spec = JSON.parse(row.spec) as { symbols?: unknown };
        if (!Array.isArray(spec.symbols)) continue;
        spec.symbols = [...new Set(spec.symbols.map((x) => (typeof x === "string" ? rename(x) : x)))];
        db.run("UPDATE strategies SET spec = ? WHERE id = ?", [JSON.stringify(spec), row.id]);
      } catch {
        // A spec that does not parse is left as it is.
      }
    }
    db.run("INSERT OR REPLACE INTO kv (k, v, updated_at) VALUES (?, ?, ?)", [RENAMED_KEY, "1", Date.now()]);
  })();
}

/**
 * Daily results were once keyed by trading day alone. Two accounts can trade
 * on the same day, so the key now includes the account.
 */
function rekeyDaily(db: Database): void {
  const columns = db
    .query<{ name: string }, []>("PRAGMA table_info(daily)")
    .all()
    .map((c) => c.name);
  if (columns.includes("account")) return;
  db.exec(`
    BEGIN;
    ALTER TABLE daily RENAME TO daily_by_day;
    CREATE TABLE daily (
      account TEXT NOT NULL DEFAULT '',
      trading_day TEXT NOT NULL,
      start_balance REAL NOT NULL, end_balance REAL,
      pnl REAL NOT NULL DEFAULT 0, trades INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0, fees REAL NOT NULL DEFAULT 0,
      loss_floor REAL, briefing TEXT, review TEXT,
      PRIMARY KEY (account, trading_day)
    );
    INSERT INTO daily
      (account, trading_day, start_balance, end_balance, pnl, trades, wins, fees, loss_floor, briefing, review)
      SELECT '', trading_day, start_balance, end_balance, pnl, trades, wins, fees, loss_floor, briefing, review
      FROM daily_by_day;
    DROP TABLE daily_by_day;
    COMMIT;
  `);
}

/**
 * Experiments record how far each one got (see ExperimentStage in
 * src/learning/lab.ts). Those run before that was recorded are labeled from
 * the reason the lab wrote at the time.
 */
function labelExperimentStages(db: Database): void {
  db.exec(`
    UPDATE experiments SET stage = CASE
      WHEN verdict = 'pass' THEN 'passed'
      WHEN verdict = 'invalid' THEN 'invalid'
      WHEN notes LIKE 'Only % in-sample trades%' THEN 'history_trades'
      WHEN notes LIKE 'In-sample %' THEN 'history_edge'
      WHEN notes LIKE 'Average hold%' THEN 'hold'
      WHEN notes LIKE 'Only % out-of-sample trades%' THEN 'unseen_trades'
      WHEN notes LIKE 'Did not hold up%' OR notes LIKE 'Out-of-sample %' THEN 'unseen_edge'
      WHEN notes LIKE 't-statistic%' THEN 'luck'
      WHEN notes LIKE 'Passed the tests, but%' THEN 'crowded'
    END
    WHERE stage IS NULL
  `);
}

function ensureColumns(db: Database): void {
  for (const [table, column, type] of ADDED_COLUMNS) {
    const columns = db
      .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
      .all()
      .map((c) => c.name);
    if (!columns.includes(column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }
}

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  // Before the schema, which would otherwise see the old table and leave it.
  const hasDaily = db
    .query<{ n: number }, []>(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'daily'"
    )
    .get();
  if (hasDaily && hasDaily.n > 0) rekeyDaily(db);
  db.exec(SCHEMA);
  ensureColumns(db);
  labelExperimentStages(db);
  renameToMarkets(db);
  // After the columns, which an older database gains only just above.
  db.exec("CREATE INDEX IF NOT EXISTS idx_experiments_key ON experiments(spec_key, t)");
  return db;
}

/**
 * The account results are being recorded against. Shared by everything that
 * holds the same database, so a change of account reaches all of it at once.
 */
const SCOPES = new WeakMap<Db, { account: string }>();

export function accountScope(db: Db): { account: string } {
  let scope = SCOPES.get(db);
  if (!scope) {
    scope = { account: "" };
    SCOPES.set(db, scope);
  }
  return scope;
}

/** Small JSON key/value store for engine state that must survive restarts. */
export class KvStore {
  constructor(
    private db: Db,
    private now: () => number = Date.now
  ) {}

  get<T>(key: string): T | undefined {
    const row = this.db
      .query<{ v: string }, [string]>("SELECT v FROM kv WHERE k = ?")
      .get(key);
    if (!row) return undefined;
    try {
      return JSON.parse(row.v) as T;
    } catch {
      return undefined;
    }
  }

  set(key: string, value: unknown): void {
    this.db
      .query(
        `INSERT INTO kv (k, v, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(value), this.now());
  }

  delete(key: string): void {
    this.db.query("DELETE FROM kv WHERE k = ?").run(key);
  }
}

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
