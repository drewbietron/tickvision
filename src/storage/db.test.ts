import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db";

describe("rows written under a micro's name", () => {
  it("are renamed to their market once, keeping the contract a trade went in", () => {
    const dir = mkdtempSync(join(tmpdir(), "market-ai-db-"));
    const path = join(dir, "test.db");
    try {
      let db = openDb(path);
      const candidate = (t: number, symbol: string) =>
        db.run(
          `INSERT INTO candidates (t, trading_day, symbol, strategy_id, strategy_name, side, entry, stop, target, risk_ticks, target_r, features, stage, action)
           VALUES (?, '2026-09-30', ?, 's', 'S', 'long', 1, 0, 2, 4, 2, '{}', 'jev', 'shadow')`,
          [t, symbol]
        );
      candidate(1, "MNQ");
      candidate(2, "MBT");
      candidate(3, "UB");
      const trade = (symbol: string, vehicle: string | null) =>
        db.run(
          `INSERT INTO trades (mode, symbol, vehicle, strategy_id, strategy_name, side, qty, entry_t, entry_price, initial_stop, stop_price, target_price, status, trading_day)
           VALUES ('paper', ?, ?, 's', 'S', 'long', 1, 1, 1, 0, 0, 2, 'closed', '2026-09-30')`,
          [symbol, vehicle]
        );
      trade("MNQ", null); // went in micros
      trade("MGC", "GC"); // went in the full-size contract
      db.run(
        `INSERT INTO history_cases (t, symbol, strategy_id, strategy_name, side, target_r, features, outcome, outcome_r, outcome_t)
         VALUES (1, 'MCL', 's', 'S', 'long', 2, '{}', 'win', 2, 2)`
      );
      db.run(
        `INSERT INTO experiments (t, strategy_id, strategy_name, origin, symbol, verdict)
         VALUES (1, 's', 'S', 'seed', 'MNQ,MES,MBT,HO', 'failed')`
      );
      db.run(
        `INSERT INTO strategies (id, name, status, origin, spec, created_at, updated_at)
         VALUES ('s', 'S', 'shadow', 'seed', ?, 1, 1)`,
        [JSON.stringify({ id: "s", symbols: ["MNQ", "MGC", "ZN"] })]
      );
      // As a database from before the change: the rename has not run.
      db.run("DELETE FROM kv WHERE k = 'markets_as_symbols'");
      db.close();

      db = openDb(path);
      const column = (sql: string) => db.query<{ v: string | null }, []>(sql).all().map((r) => r.v);
      expect(column("SELECT symbol AS v FROM candidates ORDER BY t")).toEqual(["NQ", "BTC", "UB"]);
      expect(column("SELECT symbol || ' in ' || vehicle AS v FROM trades ORDER BY id")).toEqual(["NQ in MNQ", "GC in GC"]);
      expect(column("SELECT symbol AS v FROM history_cases")).toEqual(["CL"]);
      expect(column("SELECT symbol AS v FROM experiments")).toEqual(["NQ,ES,BTC,HO"]);
      expect(JSON.parse(column("SELECT spec AS v FROM strategies")[0] as string).symbols).toEqual(["NQ", "GC", "ZN"]);

      // It runs once. A trade recorded since, on NQ in micros, is left as written.
      db.run(
        `INSERT INTO trades (mode, symbol, vehicle, strategy_id, strategy_name, side, qty, entry_t, entry_price, initial_stop, stop_price, target_price, status, trading_day)
         VALUES ('paper', 'NQ', 'MNQ', 's', 'S', 'long', 1, 2, 1, 0, 0, 2, 'closed', '2026-10-01')`
      );
      db.close();
      db = openDb(path);
      expect(column("SELECT symbol || ' in ' || vehicle AS v FROM trades ORDER BY id")).toEqual(["NQ in MNQ", "GC in GC", "NQ in MNQ"]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
