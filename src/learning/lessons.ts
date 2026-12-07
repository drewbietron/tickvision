/**
 * Lessons: short rules of thumb the LLM writes after reviewing its own trades.
 *
 * Lessons are fed back into later decisions, and then held to account: each
 * one tracks the results of the trades it was shown for. A lesson that keeps
 * company with losing trades is retired.
 */

import type { Clock } from "../core/clock";
import { parseJson, type Db } from "../storage/db";

export interface Lesson {
  id: number;
  text: string;
  /** Strategy ids, symbols, regimes, sessions, or "general" */
  tags: string[];
  status: "active" | "retired";
  source: string;
  createdAt: number;
  uses: number;
  wins: number;
  sumR: number;
}

export interface LessonOptions {
  maxActive: number;
  /** Uses before a lesson can be judged */
  minUsesToJudge: number;
  /** Average R at or below which a judged lesson is retired */
  retireBelowAvgR: number;
}

const DEFAULTS: LessonOptions = {
  maxActive: 40,
  minUsesToJudge: 8,
  retireBelowAvgR: -0.25,
};

type Row = Record<string, unknown>;

const fromRow = (r: Row): Lesson => ({
  id: r.id as number,
  text: r.text as string,
  tags: parseJson<string[]>(r.tags as string, []),
  status: r.status as "active" | "retired",
  source: r.source as string,
  createdAt: r.created_at as number,
  uses: r.uses as number,
  wins: r.wins as number,
  sumR: r.sum_r as number,
});

const normalize = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Word-overlap similarity in [0, 1], enough to catch near-duplicate lessons. */
export function similarity(a: string, b: string): number {
  const wa = new Set(normalize(a).split(" ").filter((w) => w.length > 3));
  const wb = new Set(normalize(b).split(" ").filter((w) => w.length > 3));
  if (wa.size === 0 || wb.size === 0) return 0;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / Math.min(wa.size, wb.size);
}

export class Lessons {
  private opts: LessonOptions;

  constructor(
    private db: Db,
    private clock: Clock,
    opts: Partial<LessonOptions> = {}
  ) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  active(): Lesson[] {
    return this.db
      .query<Row, []>("SELECT * FROM lessons WHERE status = 'active' ORDER BY id")
      .all()
      .map(fromRow);
  }

  all(limit = 200): Lesson[] {
    return this.db
      .query<Row, [number]>("SELECT * FROM lessons ORDER BY id DESC LIMIT ?")
      .all(limit)
      .map(fromRow);
  }

  /**
   * Store a lesson. Returns null when it duplicates an existing one or is too
   * short or too long to be a usable rule.
   */
  add(text: string, tags: string[], source: string): Lesson | null {
    const clean = text.trim().replace(/\s+/g, " ");
    if (clean.length < 20 || clean.length > 400) return null;
    if (this.active().some((l) => similarity(l.text, clean) >= 0.8)) return null;

    const res = this.db
      .query(
        "INSERT INTO lessons (text, tags, status, source, created_at) VALUES (?, ?, 'active', ?, ?)"
      )
      .run(
        clean,
        JSON.stringify([...new Set(tags.map((t) => t.toLowerCase()))]),
        source,
        this.clock.now()
      );
    this.enforceLimit();
    const row = this.db
      .query<Row, [number]>("SELECT * FROM lessons WHERE id = ?")
      .get(Number(res.lastInsertRowid));
    return row ? fromRow(row) : null;
  }

  /** Average R with a small prior toward zero, so one result does not rank a lesson. */
  static score(l: Lesson): number {
    return l.sumR / (l.uses + 3);
  }

  /** Lessons that apply to a context, best-performing first. */
  relevant(tags: string[], limit: number): Lesson[] {
    const wanted = new Set(tags.map((t) => t.toLowerCase()));
    return this.active()
      .map((l) => ({
        lesson: l,
        // A lesson about this exact strategy or market outranks a general one.
        overlap:
          2 * l.tags.filter((t) => wanted.has(t)).length +
          (l.tags.includes("general") ? 1 : 0),
      }))
      .filter((x) => x.overlap > 0)
      .sort(
        (a, b) =>
          b.overlap - a.overlap ||
          Lessons.score(b.lesson) - Lessons.score(a.lesson) ||
          b.lesson.createdAt - a.lesson.createdAt
      )
      .slice(0, limit)
      .map((x) => x.lesson);
  }

  /** Credit or blame the lessons that were in context for a closed trade. */
  recordOutcome(ids: number[], r: number): void {
    if (ids.length === 0 || !Number.isFinite(r)) return;
    const stmt = this.db.query(
      "UPDATE lessons SET uses = uses + 1, wins = wins + ?, sum_r = sum_r + ? WHERE id = ?"
    );
    for (const id of ids) stmt.run(r > 0 ? 1 : 0, r, id);
    this.retireFailing();
  }

  retire(id: number): void {
    this.db.query("UPDATE lessons SET status = 'retired' WHERE id = ?").run(id);
  }

  private retireFailing(): void {
    for (const l of this.active()) {
      if (
        l.uses >= this.opts.minUsesToJudge &&
        l.sumR / l.uses <= this.opts.retireBelowAvgR
      ) {
        this.retire(l.id);
      }
    }
  }

  private enforceLimit(): void {
    const active = this.active();
    if (active.length <= this.opts.maxActive) return;
    // Drop the weakest judged lessons first, never the one just added.
    const newest = Math.max(...active.map((l) => l.id));
    const ranked = active
      .filter((l) => l.id !== newest)
      .sort((a, b) => Lessons.score(a) - Lessons.score(b) || a.createdAt - b.createdAt);
    for (const l of ranked.slice(0, active.length - this.opts.maxActive)) {
      this.retire(l.id);
    }
  }
}
