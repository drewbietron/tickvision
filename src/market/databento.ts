/**
 * Databento: the exchange's own record of prices, bought once.
 *
 * The gateway serves about two months of bars. Databento sells CME history
 * back to 2010 by the byte: tens of dollars for a decade of one-minute bars
 * of a market's front contracts. Each contract comes back on its own, and
 * history.ts stores them and reads the rolls from them. After the import the
 * gateway keeps the record current and Databento is not needed again.
 */

import { err, ok, type Bar, type Result } from "../core/types";
import { keyFromExchangeSymbol } from "./continuous";

export const DATABENTO_URL = "https://hist.databento.com/v0";
/** CME Globex: CME, CBOT, NYMEX and COMEX products */
export const CME_DATASET = "GLBX.MDP3";
/**
 * Minute bars before this day come from a coarser feed the exchange kept
 * before its packet captures began, and may fold a day into few bars.
 */
export const CLEAN_FROM = "2017-05-21";

export interface RangeRequest {
  /** The market, e.g. "ES" */
  market: string;
  /** First day, YYYY-MM-DD, inclusive */
  start: string;
  /** Last day, YYYY-MM-DD, exclusive */
  end: string;
  /**
   * Which of the market's contracts: "front" is the two that traded most
   * the day before, which is all a joined history needs and a fraction of
   * the cost; "all" is every contract and spread listed.
   */
  contracts?: "front" | "all";
}

export interface DatabentoOptions {
  apiKey: string;
  baseUrl?: string;
  dataset?: string;
  fetchImpl?: typeof fetch;
  /** Pause before trying a refused request again; doubles each time */
  retryMs?: number;
}

/** One instrument's bars, under the name the response gave them */
export interface SymbolBars {
  /** As requested: the exchange's name ("ESZ6") or a continuous one ("ES.v.0") */
  symbol: string;
  /** The exchange's number for the contract; what names it when `symbol` does not */
  instrumentId: number | null;
  bars: Bar[];
}

/** The days an instrument id carried one of the exchange's names: from `from` up to, not including, `to` */
export interface NameSpan {
  from: number;
  to: number;
  name: string;
}

const RETRIES = 3;

export class Databento {
  private readonly base: string;
  private readonly dataset: string;
  private readonly fetchImpl: typeof fetch;
  private readonly retryMs: number;

  constructor(private readonly opts: DatabentoOptions) {
    this.base = (opts.baseUrl ?? DATABENTO_URL).replace(/\/$/, "");
    this.dataset = opts.dataset ?? CME_DATASET;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.retryMs = opts.retryMs ?? 2000;
  }

  private params(req: RangeRequest): Record<string, string> {
    const all = req.contracts === "all";
    return {
      dataset: this.dataset,
      symbols: all ? `${req.market}.FUT` : `${req.market}.v.0,${req.market}.v.1`,
      stype_in: all ? "parent" : "continuous",
      schema: "ohlcv-1m",
      start: req.start,
      end: req.end,
    };
  }

  /**
   * One request, with the key as the user of a basic login, as Databento
   * asks. Refusals for load (429) and server errors are tried again a few
   * times; anything else is an error with Databento's own words.
   */
  private async call(
    path: string,
    params: Record<string, string>,
    method: "GET" | "POST"
  ): Promise<Result<Response>> {
    const headers: Record<string, string> = {
      Authorization: `Basic ${btoa(`${this.opts.apiKey}:`)}`,
    };
    const body = new URLSearchParams(params);
    let wait = this.retryMs;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res =
          method === "GET"
            ? await this.fetchImpl(`${this.base}/${path}?${body}`, { headers })
            : await this.fetchImpl(`${this.base}/${path}`, {
                method,
                headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" },
                body: body.toString(),
              });
      } catch (e) {
        if (attempt >= RETRIES) return err(`Databento unreachable: ${e instanceof Error ? e.message : String(e)}`);
        await new Promise((r) => setTimeout(r, wait));
        wait *= 2;
        continue;
      }
      if (res.ok) return ok(res);
      const text = await res.text().catch(() => "");
      if ((res.status === 429 || res.status >= 500) && attempt < RETRIES) {
        await new Promise((r) => setTimeout(r, wait));
        wait *= 2;
        continue;
      }
      return err(`Databento ${path} ${res.status}: ${explain(text)}`);
    }
  }

  /** The cost of a request in US dollars, before making it. */
  async cost(req: RangeRequest): Promise<Result<number>> {
    const res = await this.call("metadata.get_cost", this.params(req), "GET");
    if (!res.ok) return res;
    const n = Number(await res.value.text());
    return Number.isFinite(n) ? ok(n) : err("Databento returned no cost");
  }

  /** The size a request is billed on, in bytes. */
  async size(req: RangeRequest): Promise<Result<number>> {
    const res = await this.call("metadata.get_billable_size", this.params(req), "POST");
    if (!res.ok) return res;
    const n = Number(await res.value.text());
    return Number.isFinite(n) ? ok(n) : err("Databento returned no size");
  }

  /** The first and last day the dataset covers, YYYY-MM-DD. */
  async range(): Promise<Result<{ start: string; end: string }>> {
    const res = await this.call("metadata.get_dataset_range", { dataset: this.dataset }, "GET");
    if (!res.ok) return res;
    const body = (await res.value.json().catch(() => null)) as { start?: string; end?: string } | null;
    if (!body?.start || !body?.end) return err("Databento returned no range");
    return ok({ start: body.start.slice(0, 10), end: body.end.slice(0, 10) });
  }

  /**
   * One-minute bars over the range, one entry per instrument as named in
   * the response. Asked for by continuous name, the bars are labelled
   * "ES.v.0" and the contract is told by its instrument id (see `resolve`);
   * asked for all contracts, spreads come back too and are the caller's to
   * drop, since only it knows the market's names.
   */
  async bars(req: RangeRequest): Promise<Result<SymbolBars[]>> {
    const res = await this.call(
      "timeseries.get_range",
      {
        ...this.params(req),
        encoding: "csv",
        compression: "none",
        pretty_px: "true",
        pretty_ts: "false",
        map_symbols: "true",
      },
      "POST"
    );
    if (!res.ok) return res;
    const parser = new OhlcvCsv();
    const body = res.value.body;
    if (!body) return ok(parser.finish());
    const reader = body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.push(decoder.decode(value, { stream: true }));
    }
    parser.push(decoder.decode());
    return ok(parser.finish());
  }

  /**
   * The exchange's names for instrument ids over a stretch of days, which
   * Databento looks up free of charge. The exchange reuses ids: one that
   * named the expiring front month can name something else weeks later, so
   * each id comes back with every name it carried and the days it carried
   * it, oldest first.
   */
  async resolve(ids: number[], start: string, end: string): Promise<Result<Map<number, NameSpan[]>>> {
    const out = new Map<number, NameSpan[]>();
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length; i += 1000) {
      const res = await this.call(
        "symbology.resolve",
        {
          dataset: this.dataset,
          symbols: unique.slice(i, i + 1000).join(","),
          stype_in: "instrument_id",
          stype_out: "raw_symbol",
          start_date: start,
          end_date: end,
        },
        "POST"
      );
      if (!res.ok) return res;
      const body = (await res.value.json().catch(() => null)) as {
        result?: Record<string, { d0: string; d1: string; s: string }[]>;
      } | null;
      for (const [id, intervals] of Object.entries(body?.result ?? {})) {
        const spans = (intervals ?? [])
          .filter((x) => x.s)
          .map((x) => ({ from: Date.parse(`${x.d0}T00:00:00Z`), to: Date.parse(`${x.d1}T00:00:00Z`), name: x.s }))
          .filter((x) => Number.isFinite(x.from) && Number.isFinite(x.to))
          .sort((a, b) => a.from - b.from);
        if (spans.length > 0) out.set(Number(id), spans);
      }
    }
    return ok(out);
  }
}

/**
 * One instrument's bars under the contract each belongs to. A group that
 * came back under the exchange's own name is one contract. One that came
 * back under a continuous name is told apart by what its instrument id
 * named on the day of each bar, which can be two contracts in one request.
 * Bars the id carried for another market, or for a spread, are counted as
 * dropped.
 */
export function nameBars(
  market: string,
  group: SymbolBars,
  spans: NameSpan[] | undefined
): { contracts: { key: string; bars: Bar[] }[]; dropped: number } {
  const first = group.bars[0];
  if (!first) return { contracts: [], dropped: 0 };
  const own = keyFromExchangeSymbol(market, group.symbol, first.t);
  if (own) return { contracts: [{ key: own, bars: group.bars }], dropped: 0 };

  const byKey = new Map<string, Bar[]>();
  let dropped = 0;
  // The contract a span names, worked out once from the first bar that falls in it.
  const keys = new Map<NameSpan, string | null>();
  for (const bar of group.bars) {
    const span = spans?.find((s) => bar.t >= s.from && bar.t < s.to);
    if (!span) {
      dropped++;
      continue;
    }
    if (!keys.has(span)) keys.set(span, keyFromExchangeSymbol(market, span.name, bar.t));
    const key = keys.get(span) ?? null;
    if (!key) {
      dropped++;
      continue;
    }
    const list = byKey.get(key);
    if (list) list.push(bar);
    else byKey.set(key, [bar]);
  }
  return { contracts: [...byKey].map(([key, bars]) => ({ key, bars })), dropped };
}

function explain(text: string): string {
  try {
    const body = JSON.parse(text) as { detail?: unknown; message?: unknown };
    const d = body.detail ?? body.message;
    if (typeof d === "string") return d;
    if (d) return JSON.stringify(d).slice(0, 300);
  } catch {
    // plain text
  }
  return text.slice(0, 300) || "no detail";
}

/**
 * Reads Databento's CSV as it arrives, a line at a time. Columns are found
 * by name, so their order does not matter. Times are nanoseconds since the
 * epoch (or ISO text), prices decimals, and the bar's time is its open.
 */
export class OhlcvCsv {
  private rest = "";
  private columns: Record<string, number> | null = null;
  private readonly out = new Map<string, SymbolBars>();
  /** Lines that could not be read */
  bad = 0;

  push(text: string): void {
    this.rest += text;
    let nl: number;
    while ((nl = this.rest.indexOf("\n")) >= 0) {
      this.line(this.rest.slice(0, nl));
      this.rest = this.rest.slice(nl + 1);
    }
  }

  finish(): SymbolBars[] {
    if (this.rest.trim()) this.line(this.rest);
    this.rest = "";
    const out = [...this.out.values()];
    for (const s of out) s.bars.sort((a, b) => a.t - b.t);
    return out;
  }

  private line(raw: string): void {
    const line = raw.replace(/\r$/, "");
    if (!line) return;
    const cells = line.split(",");
    if (!this.columns) {
      this.columns = Object.fromEntries(cells.map((name, i) => [name.trim(), i]));
      for (const need of ["ts_event", "open", "high", "low", "close", "volume", "symbol"]) {
        if (!(need in this.columns)) throw new Error(`Databento CSV has no "${need}" column`);
      }
      return;
    }
    const c = this.columns;
    const t = readTime(cells[c.ts_event as number] ?? "");
    const o = Number(cells[c.open as number]);
    const h = Number(cells[c.high as number]);
    const l = Number(cells[c.low as number]);
    const close = Number(cells[c.close as number]);
    const v = Number(cells[c.volume as number]);
    const symbol = (cells[c.symbol as number] ?? "").trim();
    const idCell = c.instrument_id === undefined ? "" : (cells[c.instrument_id] ?? "").trim();
    const instrumentId = /^\d+$/.test(idCell) ? Number(idCell) : null;
    if (!Number.isFinite(t) || !symbol || ![o, h, l, close].every((x) => Number.isFinite(x) && x > 0)) {
      this.bad++;
      return;
    }
    const bar: Bar = { t, o, h, l, c: close, v: Number.isFinite(v) ? v : 0 };
    const key = `${instrumentId ?? ""}|${symbol}`;
    const entry = this.out.get(key);
    if (entry) entry.bars.push(bar);
    else this.out.set(key, { symbol, instrumentId, bars: [bar] });
  }
}

/** Nanoseconds since the epoch as text, or an ISO time, to milliseconds. */
export function readTime(field: string): number {
  const s = field.trim();
  if (/^\d+$/.test(s)) {
    if (s.length <= 6) return NaN;
    return Number(s.slice(0, -6));
  }
  return Date.parse(s);
}

/** Parse a whole CSV text at once; for tests and small responses. */
export function parseOhlcvCsv(text: string): SymbolBars[] {
  const p = new OhlcvCsv();
  p.push(text);
  return p.finish();
}

/**
 * Stretches of a few months from `from` to `to` (exclusive), each ending on
 * a month boundary: requests small enough to hold while they are stored.
 */
export function monthChunks(from: string, to: string, months = 3): { start: string; end: string }[] {
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const out: { start: string; end: string }[] = [];
  let s = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (s < end) {
    const e = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + months, 1));
    const stop = e < end ? e : end;
    out.push({ start: iso(s), end: iso(stop) });
    s = stop;
  }
  return out;
}
