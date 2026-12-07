import { beforeEach, describe, expect, it } from "bun:test";
import { MemoryLedger, OpenRouterClient } from "../clients/openrouter";
import { SimClock } from "../core/clock";
import { loadConfig } from "../core/config";
import { getInstrument } from "../core/instruments";
import { Logger } from "../core/logger";
import type { Candidate } from "../core/types";
import { fitCalibration, type LabeledPoint } from "../learning/calibration";
import { openDb } from "../storage/db";
import { Journal, type CalendarRow, type TradeRow } from "../storage/journal";
import { Analyst, mergePlan, type EntryInput } from "./analyst";
import {
  buildGateState,
  decideGate,
  JevGate,
  type GateInput,
  type GateResult,
} from "./jevGate";
import {
  computeNewsWindow,
  fallbackNewsWindow,
  headlineId,
  isMajorFor,
  NewsService,
  parseCalendar,
  parseFeed,
} from "./news";

const NOW = Date.parse("2026-09-29T15:00:00Z"); // 10:00 CT
const cfg = loadConfig({});
const MNQ = getInstrument("NQ");

interface Call {
  url: string;
  body: Record<string, unknown>;
}

function ai(responses: unknown[], status = 200) {
  const calls: Call[] = [];
  const queue = [...responses];
  const clock = new SimClock(NOW);
  const client = new OpenRouterClient({
    apiKey: "k",
    clock,
    ledger: new MemoryLedger(),
    dailyBudgetUsd: 50,
    monthlyBudgetUsd: 500,
    maxRetries: 0,
    sleep: async () => {},
    fetchImpl: (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(queue.shift() ?? {}), { status });
    }) as unknown as typeof fetch,
  });
  return { client, calls, clock };
}

const chatReply = (content: unknown) => ({
  model: "m",
  choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
  usage: { prompt_tokens: 3000, completion_tokens: 400, cost: 0.02 },
});

const candidate = (over: Partial<Candidate> = {}): Candidate => ({
  t: NOW,
  symbol: "NQ",
  strategyId: "orb-long",
  strategyName: "Opening range breakout long",
  side: "long",
  entry: 20000,
  stop: 19970,
  target: 20060,
  riskTicks: 120,
  targetR: 2,
  regime: "trending_up",
  session: "rth_open",
  features: { close: 20000, atr: 20, adx: 28, rsi: 61, ema9: 19995, ema20: 19985, ema50: 19960, ema60: 19950, ema240: 19900, rvol: 1.6, vwap_dist_atr: 0.8, atr_pctile: 0.6, is_rth: 1 },
  plan: { breakevenAtR: 1.5, timeStopBars: 36 },
  ...over,
});

const gateInput = (over: Partial<GateInput> = {}): GateInput => ({
  candidate: candidate(),
  instrument: MNQ,
  strategyDescription: "Close breaks above the first 30 minutes' high on volume.",
  track: { samples: 42, winRate: 0.45, avgR: 0.22, probPositiveHere: 0.71, observationsHere: 9 },
  similar: {
    n: 2,
    wins: 1,
    avgR: 0.45,
    cases: [
      { distance: 0.3, outcome: "win", r: 1.9, regime: "trending_up", session: "rth_open", symbol: "NQ", wasTraded: false, daysAgo: 3 },
      { distance: 0.5, outcome: "loss", r: -1.0, regime: "ranging", session: "rth_open", symbol: "NQ", wasTraded: true, daysAgo: 8 },
    ],
  },
  lessons: ["Opening range breakouts fail when the range is wider than four ATRs."],
  news: { available: true, upcoming: [], headlines: [] },
  calibration: null,
  ...over,
});

// ---------------------------------------------------------------------------

const RSS = `<?xml version="1.0"?>
<rss><channel>
  <item>
    <title><![CDATA[Fed holds rates steady, signals two cuts in 2027]]></title>
    <link>https://example.com/fed</link>
    <pubDate>Tue, 29 Sep 2026 14:30:00 GMT</pubDate>
  </item>
  <item>
    <title>Oil jumps 3% as OPEC+ surprises with output cut &amp; traders scramble</title>
    <link>https://example.com/oil</link>
    <pubDate>Tue, 29 Sep 2026 13:00:00 GMT</pubDate>
  </item>
  <item><title>Hi</title><link>https://example.com/short</link></item>
  <item><title>An item from the future should be clamped to now</title>
    <pubDate>Wed, 30 Sep 2026 14:30:00 GMT</pubDate></item>
</channel></rss>`;

const ATOM = `<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <title type="html">Federal Reserve Board announces approval of application</title>
    <link href="https://www.federalreserve.gov/x.htm"/>
    <updated>2026-09-29T14:00:00Z</updated>
  </entry>
</feed>`;

describe("parseFeed", () => {
  it("reads RSS items, decoding CDATA and entities", () => {
    const items = parseFeed(RSS, NOW);
    expect(items.map((i) => i.title)).toEqual([
      "Fed holds rates steady, signals two cuts in 2027",
      "Oil jumps 3% as OPEC+ surprises with output cut & traders scramble",
      "An item from the future should be clamped to now",
    ]);
    expect(items[0]).toMatchObject({
      url: "https://example.com/fed",
      t: Date.parse("2026-09-29T14:30:00Z"),
    });
    expect(items[2]?.t).toBe(NOW);
  });

  it("reads Atom entries with href links", () => {
    const [item] = parseFeed(ATOM, NOW);
    expect(item).toMatchObject({
      title: "Federal Reserve Board announces approval of application",
      url: "https://www.federalreserve.gov/x.htm",
    });
  });

  it("returns nothing for garbage instead of throwing", () => {
    expect(parseFeed("<html><body>503</body></html>", NOW)).toEqual([]);
    expect(parseFeed("", NOW)).toEqual([]);
  });

  it("gives the same id to the same headline regardless of punctuation or case", () => {
    expect(headlineId("Fed Holds Rates Steady!")).toBe(headlineId("fed holds rates steady"));
    expect(headlineId("Fed holds rates")).not.toBe(headlineId("Fed cuts rates"));
  });
});

const event = (title: string, minutesFromNow: number, over: Partial<CalendarRow> = {}): CalendarRow => ({
  id: title,
  t: NOW + minutesFromNow * 60_000,
  title,
  country: "USD",
  impact: "High",
  forecast: null,
  previous: null,
  ...over,
});

const WINDOW = { blackoutBeforeMin: 10, blackoutAfterMin: 5, sizeCapWindowMin: 30 };

describe("calendar", () => {
  it("parses the feed format and skips malformed rows", () => {
    const rows = parseCalendar([
      { title: "CPI m/m", country: "USD", date: "2026-09-30T08:30:00-04:00", impact: "High", forecast: "0.3%", previous: "0.2%" },
      { title: "No date", country: "USD" },
      null,
      { title: "Bad date", country: "USD", date: "soon" },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      title: "CPI m/m",
      impact: "High",
      t: Date.parse("2026-09-30T12:30:00Z"),
    });
    expect(parseCalendar("nope")).toEqual([]);
  });

  it("treats high-impact US events as major for every market", () => {
    expect(isMajorFor(event("CPI m/m", 0), "equity_index")).toBe(true);
    expect(isMajorFor(event("CPI m/m", 0), "metals")).toBe(true);
    expect(isMajorFor(event("CPI m/m", 0, { impact: "Medium" }), "equity_index")).toBe(false);
    expect(isMajorFor(event("German CPI", 0, { country: "EUR" }), "equity_index")).toBe(false);
  });

  it("treats oil inventories as major for energy only", () => {
    const eia = event("Crude Oil Inventories", 0, { impact: "Medium" });
    expect(isMajorFor(eia, "energy")).toBe(true);
    expect(isMajorFor(eia, "equity_index")).toBe(false);
  });
});

describe("computeNewsWindow", () => {
  it("is clear when nothing is scheduled nearby", () => {
    expect(computeNewsWindow([event("CPI", 120)], NOW, "equity_index", WINDOW)).toEqual({
      blackout: false,
      sizeCap: false,
      event: undefined,
      minutesUntil: undefined,
    });
  });

  it("caps size as an event approaches, then blacks out", () => {
    expect(computeNewsWindow([event("CPI", 25)], NOW, "equity_index", WINDOW)).toMatchObject({
      blackout: false,
      sizeCap: true,
      event: "CPI",
      minutesUntil: 25,
    });
    expect(computeNewsWindow([event("CPI", 8)], NOW, "equity_index", WINDOW)).toMatchObject({
      blackout: true,
      sizeCap: true,
    });
  });

  it("stays blacked out briefly after the release, then clears", () => {
    expect(computeNewsWindow([event("CPI", -3)], NOW, "equity_index", WINDOW).blackout).toBe(true);
    expect(computeNewsWindow([event("CPI", -6)], NOW, "equity_index", WINDOW).blackout).toBe(false);
  });

  it("ignores events that do not matter to the instrument", () => {
    const eia = event("Crude Oil Inventories", 5, { impact: "Medium" });
    expect(computeNewsWindow([eia], NOW, "equity_index", WINDOW).blackout).toBe(false);
    expect(computeNewsWindow([eia], NOW, "energy", WINDOW).blackout).toBe(true);
  });
});

describe("fallbackNewsWindow", () => {
  const at = (iso: string) => fallbackNewsWindow(Date.parse(iso), WINDOW);

  it("assumes a release at each usual time when the calendar is missing", () => {
    expect(at("2026-09-29T12:25:00Z").blackout).toBe(true); // 07:25 CT
    expect(at("2026-09-29T13:55:00Z").blackout).toBe(true); // 08:55 CT
    expect(at("2026-09-29T17:58:00Z").blackout).toBe(true); // 12:58 CT
    expect(at("2026-09-29T12:25:00Z").event).toContain("calendar unavailable");
  });

  it("is clear away from those times and on weekends", () => {
    expect(at("2026-09-29T15:30:00Z")).toEqual({ blackout: false, sizeCap: false, event: undefined, minutesUntil: undefined });
    expect(at("2026-10-03T12:25:00Z").blackout).toBe(false); // Saturday
  });
});

describe("NewsService", () => {
  let journal: Journal;
  let clock: SimClock;
  const log = new Logger(new SimClock(NOW), "error", true).scope("news");

  beforeEach(() => {
    clock = new SimClock(NOW);
    journal = new Journal(openDb(":memory:"), clock);
  });

  const service = (
    fetchImpl: typeof fetch,
    client = ai([]).client
  ) =>
    new NewsService(journal, client, clock, log, {
      jevModel: "typesafe/jev-1.13",
      feeds: [
        { name: "A", url: "https://a.test/rss" },
        { name: "B", url: "https://b.test/rss" },
      ],
      calendarUrl: "https://cal.test/week.json",
      fetchImpl,
    });

  it("stores new headlines once and survives a failing feed", async () => {
    const fetchImpl = (async (url: string) =>
      url.includes("a.test")
        ? new Response(RSS)
        : new Response("down", { status: 503 })) as unknown as typeof fetch;
    const s = service(fetchImpl);
    expect(await s.refreshHeadlines()).toBe(3);
    expect(await s.refreshHeadlines()).toBe(0);
    expect(s.lastHeadlineFetch).toBe(NOW);
  });

  it("reports when every feed is down, without throwing", async () => {
    const s = service((async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch);
    expect(await s.refreshHeadlines()).toBe(0);
    expect(s.lastError).toBe("All news feeds failed");
  });

  it("falls back to usual release times until a calendar has loaded", async () => {
    const s = service((async () => new Response("[]")) as unknown as typeof fetch);
    const early = Date.parse("2026-09-29T12:25:00Z");
    expect(s.newsWindow(early, "equity_index", WINDOW).blackout).toBe(true);

    await s.refreshCalendar();
    // with a fresh (empty) calendar, 07:25 CT is known to be clear
    clock.set(NOW);
    expect(s.calendarFresh(NOW)).toBe(true);
    expect(s.newsWindow(NOW + 60_000, "equity_index", WINDOW).blackout).toBe(false);
  });

  it("uses the calendar once loaded", async () => {
    const week = [
      { title: "FOMC Statement", country: "USD", date: new Date(NOW + 6 * 60_000).toISOString(), impact: "High" },
    ];
    const s = service((async () => new Response(JSON.stringify(week))) as unknown as typeof fetch);
    expect(await s.refreshCalendar()).toBe(1);
    expect(s.newsWindow(NOW, "metals", WINDOW)).toMatchObject({
      blackout: true,
      event: "FOMC Statement",
      minutesUntil: 6,
    });
    expect(s.context(NOW).upcoming[0]).toMatchObject({ title: "FOMC Statement", time: "10:06 CT" });
  });

  it("classifies headlines with Jev and surfaces the relevant ones", async () => {
    const answer = (relevant: number, impact: number, direction: string, asset: string) => ({
      model: "typesafe/jev-1.13",
      answers: {
        relevant: { type: "noul", noul: relevant },
        impact: { type: "score", score: impact, confidence: 0.8, probabilities: {} },
        direction: { type: "choice", choice: direction, confidence: 0.7, probabilities: {} },
        asset: { type: "choice", choice: asset, confidence: 0.7, probabilities: {} },
      },
      usage: { input_tokens: 150, output_tokens: 20, cost: 0.0000063 },
    });
    // newest first: future-clamped item, Fed, then oil
    const { client, calls } = ai([
      answer(0.1, 0.2, "neutral", "none"),
      answer(0.95, 2.6, "bullish", "broad"),
      answer(0.9, 2.1, "neutral", "energy"),
    ]);
    const s = service((async (url: string) =>
      new Response(url.includes("a.test") ? RSS : "<rss></rss>")) as unknown as typeof fetch, client);

    await s.refreshHeadlines();
    expect(await s.classifyPending()).toBe(3);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.url).toContain("/alpha/decisions");
    expect((calls[1]?.body.state as { headline: string }).headline).toContain("Fed holds");

    const forIndex = s.context(NOW, "equity_index").headlines;
    expect(forIndex.map((h) => h.title)).toEqual([
      "Fed holds rates steady, signals two cuts in 2027",
    ]);
    const forOil = s.context(NOW, "energy").headlines.map((h) => h.title);
    expect(forOil).toHaveLength(2);
    expect(forOil[1]).toContain("Oil jumps");
    // nothing left to classify, so no further spend
    expect(await s.classifyPending()).toBe(0);
  });

  it("stops classifying, and keeps the backlog, when the classifier is down", async () => {
    const { client } = ai([{ error: { message: "boom" } }], 500);
    const s = service((async (url: string) =>
      new Response(url.includes("a.test") ? RSS : "<rss></rss>")) as unknown as typeof fetch, client);
    await s.refreshHeadlines();
    expect(await s.classifyPending()).toBe(0);
    expect(journal.unclassifiedNews(0, 10)).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------

describe("buildGateState", () => {
  it("describes the trade, its history and the news in plain terms", () => {
    const s = buildGateState(gateInput()) as Record<string, Record<string, unknown>>;
    expect(s.trade).toMatchObject({
      direction: "long",
      entry_price: 20000,
      stop_price: 19970,
      target_price: 20060,
      reward_to_risk: 2,
      stop_distance_in_atr: 1.5,
    });
    expect(s.market?.regime).toBe("trending_up");
    expect(s.track_record).toMatchObject({ outcomes_observed: 42, win_rate: 0.45 });
    expect((s.similar_past_setups as { count: number }).count).toBe(2);
  });

  it("says so honestly when there is no history yet", () => {
    const s = buildGateState(
      gateInput({
        track: { samples: 0, winRate: null, avgR: null, probPositiveHere: 0.5, observationsHere: 0 },
        similar: { n: 0, wins: 0, avgR: 0, cases: [] },
        lessons: [],
      })
    ) as Record<string, unknown>;
    expect(s.similar_past_setups).toBe("none on record yet");
    expect(s.lessons_from_past_trades).toBe("none yet");
    expect((s.track_record as { win_rate: unknown }).win_rate).toBe("unknown");
  });

  it("stays well inside Jev's 32k-token context", () => {
    const chars = JSON.stringify(buildGateState(gateInput())).length;
    expect(chars).toBeLessThan(6000);
  });
});

describe("decideGate", () => {
  const p = cfg.pipeline;
  const scores = (over = {}) => ({ pRaw: 0.62, quality: 2.5, newsRisk: 0.1, targetR: 2, ...over });

  it("passes a good setup before calibration, and says it is uncalibrated", () => {
    const d = decideGate(scores(), null, p);
    expect(d.pass).toBe(true);
    expect(d.calibrated).toBe(false);
    expect(d.pWin).toBe(0.62);
    expect(d.reason).toContain("uncalibrated");
  });

  it("fails on low probability, low quality, or high news risk", () => {
    expect(decideGate(scores({ pRaw: 0.5 }), null, p)).toMatchObject({ pass: false });
    expect(decideGate(scores({ quality: 1 }), null, p).reason).toContain("quality");
    expect(decideGate(scores({ newsRisk: 0.8 }), null, p).reason).toContain("News risk");
  });

  it("requires positive expected value even when probability clears the bar", () => {
    // 56% at 0.8R reward: 0.56*0.8 - 0.44*1.05 = -0.01R
    const d = decideGate(scores({ pRaw: 0.56, targetR: 0.8 }), null, p);
    expect(d.pass).toBe(false);
    expect(d.reason).toContain("Expected value");
  });

  // A classifier whose 0.62 really wins 38% of the time, and whose 0.40 wins 20%
  const overconfident: LabeledPoint[] = Array.from({ length: 400 }, (_, i) => {
    const high = i % 2 === 0;
    const k = Math.floor(i / 2);
    const win = high ? k % 50 < 19 : k % 5 === 0;
    return { p: high ? 0.62 : 0.4, win, r: win ? 1.9 : -1.05 };
  });

  it("the test data has the win rates it claims", () => {
    const rate = (p: number) => {
      const xs = overconfident.filter((x) => x.p === p);
      return xs.filter((x) => x.win).length / xs.length;
    };
    expect(rate(0.62)).toBe(0.38);
    expect(rate(0.4)).toBe(0.2);
  });

  it("uses calibrated probability once calibration is trusted", () => {
    const model = fitCalibration(overconfident, 60);
    expect(model.trusted).toBe(true);

    // Uncalibrated, a raw 0.62 sails through. Calibrated, it is a 38% setup:
    // 0.38 * 1.9R - 0.62 * 1.05R = +0.06R, positive but under the 0.10R minimum.
    expect(decideGate(scores(), null, p).pass).toBe(true);
    const d = decideGate(scores(), model, p);
    expect(d.calibrated).toBe(true);
    expect(d.pWin).toBeGreaterThan(0.36);
    expect(d.pWin).toBeLessThan(0.4);
    expect(d.expectedR).toBeGreaterThan(0);
    expect(d.expectedR).toBeLessThan(0.1);
    expect(d.pass).toBe(false);
    expect(d.reason).toContain("calibrated win rate");

    expect(decideGate(scores({ pRaw: 0.4 }), model, p).pWin).toBeLessThan(0.25);
  });

  it("passes a calibrated setup with enough edge", () => {
    // 0.62 really wins 46%: 0.46 * 1.9R - 0.54 * 1.05R = +0.31R
    const decent: LabeledPoint[] = Array.from({ length: 400 }, (_, i) => {
      const high = i % 2 === 0;
      const k = Math.floor(i / 2);
      const win = high ? k % 50 < 23 : k % 5 === 0;
      return { p: high ? 0.62 : 0.4, win, r: win ? 1.9 : -1.05 };
    });
    const d = decideGate(scores(), fitCalibration(decent, 60), p);
    expect(d.calibrated).toBe(true);
    expect(d.pass).toBe(true);
    expect(d.expectedR).toBeGreaterThan(0.2);
    expect(d.reason).not.toContain("uncalibrated");
  });

  it("ignores calibration that has not earned trust", () => {
    const model = fitCalibration(overconfident.slice(0, 20), 60);
    expect(model.trusted).toBe(false);
    expect(decideGate(scores(), model, p).calibrated).toBe(false);
  });
});

describe("JevGate", () => {
  const answers = {
    win: { type: "noul", noul: 0.64 },
    quality: { type: "score", score: 2.8, confidence: 0.7, probabilities: {} },
    regime: { type: "choice", choice: "trending_up", confidence: 0.8, probabilities: {} },
    news_risk: { type: "noul", noul: 0.05 },
  };

  it("scores a candidate through the Decisions API", async () => {
    const { client, calls } = ai([
      { model: "typesafe/jev-1.13", answers, usage: { input_tokens: 700, output_tokens: 60, cost: 0.0000294 } },
    ]);
    const r = await new JevGate(client, "typesafe/jev-1.13", cfg.pipeline).evaluate(gateInput());
    expect(r).toMatchObject({ ok: true, pass: true, pRaw: 0.64, quality: 2.8, regime: "trending_up" });
    expect(r.costUsd).toBeCloseTo(0.0000294, 10);
    expect(Object.keys(calls[0]?.body.questions as object)).toEqual([
      "win",
      "quality",
      "regime",
      "news_risk",
    ]);
  });

  it("fails closed when the classifier cannot be reached", async () => {
    const { client } = ai([{ error: { message: "down" } }], 500);
    const r = await new JevGate(client, "typesafe/jev-1.13", cfg.pipeline).evaluate(gateInput());
    expect(r.ok).toBe(false);
    expect(r.pass).toBe(false);
    expect(r.reason).toContain("Classifier unavailable");
  });
});

// ---------------------------------------------------------------------------

describe("mergePlan", () => {
  const base = { breakevenAtR: 1.5, trailAtrMult: 3, trailAfterR: 1, timeStopBars: 36 };

  it("accepts suggestions that make management more protective", () => {
    expect(
      mergePlan(base, { breakeven_at_r: 1, trail_atr_mult: 2, max_hold_bars: 12 })
    ).toEqual({ breakevenAtR: 1, trailAtrMult: 2, trailAfterR: 1, timeStopBars: 12 });
  });

  it("ignores suggestions that would loosen it", () => {
    expect(
      mergePlan(base, { breakeven_at_r: 4, trail_atr_mult: 6, max_hold_bars: 400 })
    ).toEqual(base);
  });

  it("never allows breakeven inside 1R", () => {
    expect(mergePlan(base, { breakeven_at_r: 0.2 }).breakevenAtR).toBe(1);
    expect(mergePlan({}, { breakeven_at_r: 0.1 }).breakevenAtR).toBe(1);
  });

  it("ignores nulls and junk", () => {
    expect(
      mergePlan(base, { breakeven_at_r: null, trail_atr_mult: "tight", max_hold_bars: NaN })
    ).toEqual(base);
    expect(mergePlan(base, undefined)).toEqual(base);
  });
});

const gateResult: GateResult = {
  ok: true,
  pass: true,
  pRaw: 0.64,
  pWin: 0.64,
  calibrated: false,
  quality: 2.8,
  expectedR: 0.9,
  regime: "trending_up",
  newsRisk: 0.05,
  reason: "",
  answers: null,
  costUsd: 0,
  latencyMs: 0,
};

const entryInput = (): EntryInput => ({
  ...gateInput(),
  gate: gateResult,
  account: {
    accountType: "combine",
    dayPnl: 120,
    cushion: 2120,
    maxLossLimit: 2000,
    tradesToday: 1,
    maxTradesPerDay: 8,
    minutesToHardClose: 310,
    openPositions: [],
  },
  recentBars: [{ time: "09:55", o: 19990, h: 20002, l: 19985, c: 20000, v: 900 }],
  briefing: null,
});

describe("Analyst.decideEntry", () => {
  const take = {
    decision: "take",
    confidence: 0.66,
    size_factor: 0.75,
    thesis: "Price broke the opening range high on 1.6x volume with the 15-minute trend up, and the same setup won in similar conditions three days ago.",
    risks: ["Range was already extended"],
    invalidation: "A close back inside the opening range",
    management: { breakeven_at_r: 1, trail_atr_mult: null, max_hold_bars: 24 },
  };

  it("returns a decision with a thesis and a tightened plan", async () => {
    const { client, calls } = ai([chatReply(take)]);
    const r = await new Analyst(client, cfg.ai).decideEntry(entryInput());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({
      decision: "take",
      confidence: 0.66,
      sizeFactor: 0.75,
      plan: { breakevenAtR: 1, timeStopBars: 24 },
    });
    expect(r.value.thesis).toContain("opening range");
    // the highest-stakes call goes to the strongest model
    expect(calls[0]?.body.model).toBe("anthropic/claude-fable-5.1");

    const sent = JSON.parse((calls[0]?.body.messages as { content: string }[])[1]!.content);
    expect(sent.account.cushion_above_loss_limit_usd).toBe(2120);
    expect(sent.classifier_screen.win_probability).toBe(0.64);
    expect(sent.similar_past_setups.count).toBe(2);
  });

  it("clamps out-of-range numbers from the model", async () => {
    const { client } = ai([chatReply({ ...take, confidence: 7, size_factor: 40 })]);
    const r = await new Analyst(client, cfg.ai).decideEntry(entryInput());
    expect(r.ok && r.value.confidence).toBe(1);
    expect(r.ok && r.value.sizeFactor).toBe(1);
  });

  it("rejects a reply with no decision or no real thesis", async () => {
    const a = ai([chatReply({ ...take, decision: "maybe" })]);
    expect((await new Analyst(a.client, cfg.ai).decideEntry(entryInput())).ok).toBe(false);
    const b = ai([chatReply({ ...take, thesis: "Looks good" })]);
    expect((await new Analyst(b.client, cfg.ai).decideEntry(entryInput())).ok).toBe(false);
  });

  it("returns an error, not a trade, when the model is unreachable", async () => {
    const { client } = ai([{ error: { message: "down" } }], 500);
    const r = await new Analyst(client, cfg.ai).decideEntry(entryInput());
    expect(r.ok).toBe(false);
  });
});

const trade = (over: Partial<TradeRow> = {}): TradeRow => ({
  id: 1,
  candidateId: 1,
  mode: "paper",
  symbol: "NQ",
  contractId: null,
  vehicle: null,
  strategyId: "orb-long",
  strategyName: "Opening range breakout long",
  side: "long",
  qty: 2,
  entryT: NOW,
  entryPrice: 20000,
  initialStop: 19970,
  stopPrice: 19970,
  targetPrice: 20060,
  exitT: NOW + 1_800_000,
  exitPrice: 19969.75,
  exitReason: "stop",
  pnl: -62.94,
  fees: 2.44,
  rMultiple: -1.05,
  maeR: 1,
  mfeR: 0.3,
  status: "closed",
  thesis: "Breakout on volume",
  plan: {},
  reflection: null,
  regime: "trending_up",
  session: "rth_open",
  tradingDay: "2026-09-29",
  lessonsUsed: [],
  brokerRefs: {},
  ...over,
});

describe("Analyst.reviewPosition", () => {
  const review = () => ({
    trade: trade({ status: "open", exitT: null, exitPrice: null }),
    instrument: MNQ,
    price: 20010,
    openR: 0.33,
    barsHeld: 4,
    features: candidate().features,
    news: { available: true, upcoming: [], headlines: [] },
  });
  const screen = (p: number) => ({
    model: "typesafe/jev-1.13",
    answers: { thesis_intact: { type: "noul", noul: p } },
    usage: { input_tokens: 400, output_tokens: 10, cost: 0.0000168 },
  });

  it("holds without calling the LLM when the classifier is comfortable", async () => {
    const { client, calls } = ai([screen(0.8)]);
    const r = await new Analyst(client, cfg.ai).reviewPosition(review());
    expect(r.ok && r.value).toMatchObject({ action: "hold", escalated: false });
    expect(calls).toHaveLength(1);
  });

  it("escalates to the LLM only when the classifier doubts the thesis", async () => {
    const { client, calls } = ai([
      screen(0.2),
      chatReply({ action: "exit", reason: "Price lost VWAP and the 15-minute trend turned down." }),
    ]);
    const r = await new Analyst(client, cfg.ai).reviewPosition(review());
    expect(r.ok && r.value).toMatchObject({ action: "exit", escalated: true, thesisIntact: 0.2 });
    expect(calls).toHaveLength(2);
    // reviews use the cheaper model
    expect(calls[1]?.body.model).toBe("anthropic/claude-opus-5.5");
    expect(r.ok && r.value.costUsd).toBeCloseTo(0.0200168, 8);
  });
});

describe("Analyst.reflect", () => {
  const ctx = { strategyDescription: "Breakout", entryContext: { regime: "trending_up" } };

  it("extracts a lesson when there is one", async () => {
    const { client } = ai([
      chatReply({
        assessment: "Entered a breakout 40 minutes after the range formed, into a stretched move.",
        error: "entry",
        lesson: "Skip opening range breakouts that trigger more than 90 minutes after the open.",
        lesson_tags: ["ORB-Long", "NQ"],
      }),
    ]);
    const r = await new Analyst(client, cfg.ai).reflect(trade(), ctx);
    expect(r.ok && r.value).toMatchObject({
      error: "entry",
      lessonTags: ["orb-long", "nq"],
    });
    expect(r.ok && r.value.lesson).toContain("90 minutes");
  });

  it("accepts that most trades teach nothing", async () => {
    const { client } = ai([
      chatReply({ assessment: "Sound trade, normal loss.", error: "none", lesson: null, lesson_tags: [] }),
    ]);
    const r = await new Analyst(client, cfg.ai).reflect(trade(), ctx);
    expect(r.ok && r.value.lesson).toBeNull();
  });
});

describe("Analyst.proposeStrategies", () => {
  const input = {
    existing: [],
    recentVerdicts: [],
    lessons: [],
    symbols: ["NQ"],
    count: 3,
  };
  const good = {
    name: "VWAP reclaim long",
    description: "Price reclaims VWAP after a morning flush.",
    side: "long",
    entry: { all: [{ left: "close", op: "crosses_above", right: "vwap" }, { left: "rvol", op: ">=", right: 1.2 }] },
    stop: { type: "atr", mult: 1.5 },
    target: { type: "r", mult: 2 },
    windows: [{ start: "09:00", end: "13:00" }],
    cooldownBars: 12,
    management: { breakevenAtR: 1 },
  };

  it("returns valid proposals and explains the rejected ones", async () => {
    const { client, calls } = ai([
      chatReply({
        strategies: [
          good,
          { ...good, name: "Uses a made-up feature", entry: { left: "order_flow_delta", op: ">", right: 0 } },
          { ...good, name: "Scalper", stop: { type: "atr", mult: 0.1 } },
        ],
      }),
    ]);
    const r = await new Analyst(client, cfg.ai).proposeStrategies(input);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.specs.map((s) => s.id)).toEqual(["vwap-reclaim-long"]);
    expect(r.value.rejected).toEqual([
      { name: "Uses a made-up feature", error: 'entry: Unknown feature "order_flow_delta"' },
      { name: "Scalper", error: "stop.mult must be within [0.5, 4]" },
    ]);

    const system = (calls[0]?.body.messages as { content: string }[])[0]!.content;
    expect(system).toContain("vwap_dist_atr");
    expect(system).toContain("No scalping");
    // recursive conditions cannot be expressed as a strict schema
    expect(calls[0]?.body.response_format).toBeUndefined();
  });

  it("fails cleanly on a malformed reply", async () => {
    const { client } = ai([chatReply({ ideas: [] })]);
    expect((await new Analyst(client, cfg.ai).proposeStrategies(input)).ok).toBe(false);
  });
});

describe("Analyst.translateIdea", () => {
  const spec = {
    name: "VWAP reclaim after the first hour",
    description: "After the first hour, buy when price takes VWAP back on volume.",
    side: "long",
    entry: { all: [{ left: "ib_complete", op: ">=", right: 1 }, { left: "close", op: "crosses_above", right: "vwap" }, { left: "rvol", op: ">=", right: 1.2 }] },
    stop: { type: "atr", mult: 1.5 },
    target: { type: "r", mult: 2 },
    windows: [{ start: "09:30", end: "14:00" }],
    cooldownBars: 12,
    management: {},
  };

  it("writes the idea as strategies and says what it filled in and cannot see", async () => {
    const { client, calls } = ai([
      chatReply({
        strategies: [spec, { ...spec, name: "Needs the tape", entry: { left: "tape_speed", op: ">", right: 3 } }],
        assumptions: ["You gave no stop; used 1.5 ATR"],
        unsupported: ["Cumulative delta"],
      }),
    ]);
    const r = await new Analyst(client, cfg.ai).translateIdea("buy the VWAP reclaim after the first hour on volume", ["NQ", "ES"]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.specs.map((s) => s.name)).toEqual(["VWAP reclaim after the first hour"]);
    expect(r.value.rejected[0]?.error).toContain("tape_speed");
    expect(r.value.assumptions).toEqual(["You gave no stop; used 1.5 ATR"]);
    expect(r.value.unsupported).toEqual(["Cumulative delta"]);

    const body = calls[0]?.body as { messages: { content: string }[] };
    expect(body.messages[0]!.content).toContain("Translate faithfully");
    // the same format and rules the lab's own ideas are held to
    expect(body.messages[0]!.content).toContain("No scalping");
    expect(body.messages[1]!.content).toContain("VWAP reclaim after the first hour");
  });

  it("says so when nothing could be written", async () => {
    const { client } = ai([chatReply({ strategies: [], unsupported: ["Level 2"] })]);
    const r = await new Analyst(client, cfg.ai).translateIdea("fade the big bids on level 2", ["NQ"]);
    expect(r.ok).toBe(false);
  });
});
