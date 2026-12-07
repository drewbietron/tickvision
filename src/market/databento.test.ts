import { describe, expect, it } from "bun:test";
import type { Bar } from "../core/types";
import { Databento, monthChunks, nameBars, OhlcvCsv, parseOhlcvCsv, readTime, type SymbolBars } from "./databento";

const HEADER = "ts_event,rtype,publisher_id,instrument_id,open,high,low,close,volume,symbol";
const NS = (iso: string) => `${Date.parse(iso)}000000`;
const CSV = [
  HEADER,
  `${NS("2024-01-02T14:31:00Z")},32,1,42,4700.25,4701.00,4699.75,4700.50,1200,ESH4`,
  `${NS("2024-01-02T14:30:00Z")},32,1,42,4699.50,4700.50,4699.00,4700.25,1500,ESH4`,
  `${NS("2024-01-02T14:30:00Z")},32,1,43,4745.00,4745.25,4744.75,4745.00,12,ESM4`,
  `${NS("2024-01-02T14:30:00Z")},32,1,99,-44.75,-44.50,-45.00,-44.75,3,ESH4-ESM4`,
  "not,a,row",
  "",
].join("\n");

const bySymbol = (out: SymbolBars[]) => new Map(out.map((s) => [s.symbol, s]));

describe("Databento CSV", () => {
  it("reads bars per instrument, oldest first, with times in milliseconds", () => {
    const out = bySymbol(parseOhlcvCsv(CSV));
    expect([...out.keys()].sort()).toEqual(["ESH4", "ESM4"]);
    const es = out.get("ESH4");
    expect(es?.instrumentId).toBe(42);
    expect(es?.bars.map((b) => b.t)).toEqual([Date.parse("2024-01-02T14:30:00Z"), Date.parse("2024-01-02T14:31:00Z")]);
    expect(es?.bars[0]).toEqual({ t: Date.parse("2024-01-02T14:30:00Z"), o: 4699.5, h: 4700.5, l: 4699, c: 4700.25, v: 1500 });
  });

  it("drops lines it cannot read, including spreads priced below zero", () => {
    const p = new OhlcvCsv();
    p.push(CSV);
    const out = bySymbol(p.finish());
    expect(out.get("ESH4-ESM4")).toBeUndefined();
    expect(p.bad).toBe(2);
  });

  it("gives the same answer however the text is cut into pieces", () => {
    const whole = parseOhlcvCsv(CSV);
    const p = new OhlcvCsv();
    for (let i = 0; i < CSV.length; i += 7) p.push(CSV.slice(i, i + 7));
    expect(p.finish()).toEqual(whole);
  });

  it("keeps a continuous name's bars apart by instrument", () => {
    const csv = [
      HEADER,
      `${NS("2024-03-14T14:30:00Z")},32,1,42,5000,5001,4999,5000,10,ES.v.0`,
      `${NS("2024-03-15T14:30:00Z")},32,1,43,5050,5051,5049,5050,10,ES.v.0`,
    ].join("\n");
    const out = parseOhlcvCsv(csv);
    expect(out.map((s) => [s.symbol, s.instrumentId, s.bars.length])).toEqual([["ES.v.0", 42, 1], ["ES.v.0", 43, 1]]);
  });

  it("finds columns by name and refuses a file without them", () => {
    const reordered = ["symbol,ts_event,close,open,high,low,volume", `ESH4,${NS("2024-01-02T14:30:00Z")},2,1,3,0.5,7`].join("\n");
    const out = parseOhlcvCsv(reordered)[0];
    expect(out?.instrumentId).toBeNull();
    expect(out?.bars[0]).toMatchObject({ o: 1, h: 3, l: 0.5, c: 2, v: 7 });
    expect(() => parseOhlcvCsv("ts_event,open\n1,2")).toThrow(/no "high" column/);
  });

  it("reads nanoseconds or ISO text", () => {
    expect(readTime("1704205800000000000")).toBe(1704205800000);
    expect(readTime("2024-01-02T14:30:00.000000000Z")).toBe(Date.parse("2024-01-02T14:30:00Z"));
    expect(readTime("12")).toBeNaN();
  });
});

describe("Databento client", () => {
  function fake(responses: ((req: { url: string; init?: RequestInit }) => Response)[]) {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const call = { url: String(url), init };
      calls.push(call);
      const next = responses.shift();
      if (!next) throw new Error("no response scripted");
      return next(call);
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }
  const req = { market: "ES", start: "2024-01-01", end: "2024-04-01" };

  it("asks the cost with the key as a basic login, for the front two contracts by default", async () => {
    const { calls, fetchImpl } = fake([() => new Response("0.42"), () => new Response("3.1")]);
    const db = new Databento({ apiKey: "db-key", fetchImpl });
    expect(await db.cost(req)).toEqual({ ok: true, value: 0.42 });
    const url = new URL(calls[0]?.url ?? "");
    expect(url.pathname).toBe("/v0/metadata.get_cost");
    expect(url.searchParams.get("dataset")).toBe("GLBX.MDP3");
    expect(url.searchParams.get("symbols")).toBe("ES.v.0,ES.v.1");
    expect(url.searchParams.get("stype_in")).toBe("continuous");
    expect(url.searchParams.get("schema")).toBe("ohlcv-1m");
    expect(url.searchParams.get("start")).toBe("2024-01-01");
    expect(url.searchParams.get("end")).toBe("2024-04-01");
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Basic ${btoa("db-key:")}`);

    expect(await db.cost({ ...req, contracts: "all" })).toEqual({ ok: true, value: 3.1 });
    const all = new URL(calls[1]?.url ?? "");
    expect(all.searchParams.get("symbols")).toBe("ES.FUT");
    expect(all.searchParams.get("stype_in")).toBe("parent");
  });

  it("streams the bars as CSV it can read", async () => {
    const { calls, fetchImpl } = fake([() => new Response(CSV)]);
    const db = new Databento({ apiKey: "k", fetchImpl });
    const res = await db.bars(req);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(bySymbol(res.value).get("ESH4")?.bars).toHaveLength(2);
    expect(calls[0]?.url).toBe("https://hist.databento.com/v0/timeseries.get_range");
    expect(calls[0]?.init?.method).toBe("POST");
    const body = new URLSearchParams(String(calls[0]?.init?.body));
    expect(body.get("encoding")).toBe("csv");
    expect(body.get("map_symbols")).toBe("true");
    expect(body.get("pretty_px")).toBe("true");
  });

  it("names instruments by id, with every name an id carried and the days it carried it", async () => {
    const { calls, fetchImpl } = fake([
      () =>
        new Response(
          JSON.stringify({
            result: {
              "42": [{ d0: "2024-01-01", d1: "2024-03-15", s: "ESH4" }],
              "43": [
                { d0: "2024-01-03", d1: "2024-04-01", s: "ESM4" },
                { d0: "2024-01-01", d1: "2024-01-03", s: "ESZ3" },
              ],
            },
          })
        ),
    ]);
    const db = new Databento({ apiKey: "k", fetchImpl });
    const day = (d: string) => Date.parse(`${d}T00:00:00Z`);
    expect(await db.resolve([42, 43, 42], "2024-01-01", "2024-04-01")).toEqual({
      ok: true,
      value: new Map([
        [42, [{ from: day("2024-01-01"), to: day("2024-03-15"), name: "ESH4" }]],
        [
          43,
          [
            { from: day("2024-01-01"), to: day("2024-01-03"), name: "ESZ3" },
            { from: day("2024-01-03"), to: day("2024-04-01"), name: "ESM4" },
          ],
        ],
      ]),
    });
    const body = new URLSearchParams(String(calls[0]?.init?.body));
    expect(body.get("symbols")).toBe("42,43");
    expect(body.get("stype_in")).toBe("instrument_id");
    expect(body.get("stype_out")).toBe("raw_symbol");
  });

  it("tries again when refused for load, and gives up with Databento's words otherwise", async () => {
    const { calls, fetchImpl } = fake([
      () => new Response("slow down", { status: 429 }),
      () => new Response("1.5"),
      () => new Response(JSON.stringify({ detail: "end is after available range" }), { status: 422 }),
    ]);
    const db = new Databento({ apiKey: "k", fetchImpl, retryMs: 1 });
    expect(await db.cost(req)).toEqual({ ok: true, value: 1.5 });
    expect(calls).toHaveLength(2);
    const bad = await db.cost(req);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("end is after available range");
  });

  it("reads the dataset's range", async () => {
    const { fetchImpl } = fake([
      () => new Response(JSON.stringify({ start: "2010-06-06T00:00:00.000000000Z", end: "2026-09-30T00:00:00.000000000Z" })),
    ]);
    const db = new Databento({ apiKey: "k", fetchImpl });
    expect(await db.range()).toEqual({ ok: true, value: { start: "2010-06-06", end: "2026-09-30" } });
  });
});

describe("monthChunks", () => {
  it("cuts a range into stretches ending on month boundaries, the last one short", () => {
    expect(monthChunks("2017-05-21", "2018-01-15")).toEqual([
      { start: "2017-05-21", end: "2017-08-01" },
      { start: "2017-08-01", end: "2017-11-01" },
      { start: "2017-11-01", end: "2018-01-15" },
    ]);
    expect(monthChunks("2026-09-01", "2026-09-01")).toEqual([]);
  });
});

describe("naming bars by the day", () => {
  const day = (d: string) => Date.parse(`${d}T00:00:00Z`);
  const bar = (d: string, hour: number, c: number): Bar => ({ t: day(d) + hour * 3_600_000, o: c, h: c, l: c, c, v: 10 });

  it("keeps the expiring front month when its id is given to something else later in the request", () => {
    // Natural gas, November 2021 to February 2022: the December contract's id
    // named it until it expired, then named another market for longer.
    const group = { symbol: "NG.v.0", instrumentId: 7, bars: [bar("2021-11-01", 15, 5.4), bar("2021-11-24", 15, 5.0), bar("2021-12-20", 15, 70)] };
    const spans = [
      { from: day("2021-11-01"), to: day("2021-11-27"), name: "NGZ1" },
      { from: day("2021-11-27"), to: day("2022-02-01"), name: "CLH2" },
    ];
    const named = nameBars("NG", group, spans);
    expect(named.contracts.map((c) => [c.key, c.bars.length])).toEqual([["NGZ21", 2]]);
    expect(named.dropped).toBe(1);
  });

  it("splits an id that named two contracts of the same market", () => {
    const group = { symbol: "ES.v.1", instrumentId: 43, bars: [bar("2024-01-02", 15, 4800), bar("2024-01-03", 15, 4810), bar("2024-02-01", 15, 4900)] };
    const spans = [
      { from: day("2024-01-01"), to: day("2024-01-03"), name: "ESZ3" },
      { from: day("2024-01-03"), to: day("2024-04-01"), name: "ESM4" },
    ];
    expect(nameBars("ES", group, spans).contracts.map((c) => [c.key, c.bars.length])).toEqual([["ESZ23", 1], ["ESM24", 2]]);
  });

  it("takes the exchange's own name as it is, and sets aside what has no name", () => {
    const own = { symbol: "ESH4", instrumentId: 42, bars: [bar("2024-01-02", 15, 4800)] };
    expect(nameBars("ES", own, undefined)).toEqual({ contracts: [{ key: "ESH24", bars: own.bars }], dropped: 0 });
    const unnamed = { symbol: "ES.v.0", instrumentId: 99, bars: [bar("2024-01-02", 15, 4800)] };
    expect(nameBars("ES", unnamed, undefined)).toEqual({ contracts: [], dropped: 1 });
  });
});
