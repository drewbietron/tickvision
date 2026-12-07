/**
 * News and economic calendar.
 *
 * Two jobs. The calendar drives hard risk rules: no entries around major
 * scheduled releases, and reduced size near them. Headlines are classified by
 * Jev for relevance and become context for the LLM.
 *
 * Every fetch fails soft. Missing news must never stop the engine; the risk
 * engine simply has less to go on and the dashboard says so.
 */

import type { JevQuestion, OpenRouterClient } from "../clients/openrouter";
import type { Clock } from "../core/clock";
import { errorMessage, type ScopedLogger } from "../core/logger";
import { hashString } from "../core/random";
import { ctParts, ctTimeString } from "../core/time";
import type { AssetGroup } from "../core/types";
import type { NewsWindow } from "../risk/riskEngine";
import type { CalendarRow, Journal, NewsRow } from "../storage/journal";

export interface FeedSource {
  name: string;
  url: string;
}

export const DEFAULT_FEEDS: FeedSource[] = [
  { name: "CNBC Markets", url: "https://www.cnbc.com/id/20910258/device/rss/rss.html" },
  { name: "MarketWatch", url: "https://feeds.content.dowjones.io/public/rss/mw_topstories" },
  { name: "Federal Reserve", url: "https://www.federalreserve.gov/feeds/press_all.xml" },
  { name: "CoinDesk", url: "https://www.coindesk.com/arc/outboundfeeds/rss/" },
  {
    name: "Google News",
    url: "https://news.google.com/rss/search?q=%22federal+reserve%22+OR+%22stock+futures%22+OR+%22crude+oil%22+OR+%22gold+prices%22+OR+%22bitcoin+price%22+when:1d&hl=en-US&gl=US&ceid=US:en",
  },
];

export const CALENDAR_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";

export interface RawHeadline {
  title: string;
  url: string | null;
  t: number;
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
};

function decode(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&[a-z#0-9]+;/gi, (m) => ENTITIES[m.toLowerCase()] ?? " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tag(block: string, name: string): string | null {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i").exec(block);
  return m?.[1] !== undefined ? decode(m[1]) : null;
}

/** Parse RSS 2.0 or Atom into headlines. Tolerant of malformed feeds. */
export function parseFeed(xml: string, now: number): RawHeadline[] {
  const out: RawHeadline[] = [];
  const blocks = xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) ?? [];

  for (const block of blocks) {
    const title = tag(block, "title");
    if (!title || title.length < 8) continue;

    let url = tag(block, "link");
    if (!url) {
      const href = /<link[^>]*href="([^"]+)"/i.exec(block);
      url = href?.[1] ?? null;
    }

    const dateText =
      tag(block, "pubDate") ?? tag(block, "published") ?? tag(block, "updated");
    const parsed = dateText ? Date.parse(dateText) : NaN;
    // Undated items are treated as current; future-dated ones are clamped.
    const t = Number.isFinite(parsed) ? Math.min(parsed, now) : now;

    out.push({ title: title.slice(0, 300), url, t });
  }
  return out;
}

export function headlineId(title: string): string {
  const normalized = title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return `h${hashString(normalized).toString(36)}`;
}

interface CalendarFeedItem {
  title?: string;
  country?: string;
  date?: string;
  impact?: string;
  forecast?: string;
  previous?: string;
}

export function parseCalendar(items: unknown): CalendarRow[] {
  if (!Array.isArray(items)) return [];
  const out: CalendarRow[] = [];
  for (const raw of items as CalendarFeedItem[]) {
    if (!raw || typeof raw.title !== "string" || typeof raw.date !== "string") continue;
    const t = Date.parse(raw.date);
    if (!Number.isFinite(t)) continue;
    const country = String(raw.country ?? "");
    out.push({
      id: `${country}:${raw.title}:${raw.date}`.slice(0, 200),
      t,
      title: raw.title,
      country,
      impact: String(raw.impact ?? "Low"),
      forecast: raw.forecast ? String(raw.forecast) : null,
      previous: raw.previous ? String(raw.previous) : null,
    });
  }
  return out;
}

/** Releases that matter to one asset group even when not rated high impact. */
const GROUP_EVENTS: Partial<Record<AssetGroup, RegExp>> = {
  energy: /crude oil inventories|opec/i,
  agriculture: /wasde|crop production|grain stocks|prospective plantings|acreage|cattle on feed|hogs and pigs/i,
};

export function isMajorFor(event: CalendarRow, group: AssetGroup): boolean {
  if (event.country !== "USD" && event.country !== "All") return false;
  if (event.impact === "High") return true;
  const special = GROUP_EVENTS[group];
  return special !== undefined && special.test(event.title);
}

export interface NewsWindowConfig {
  blackoutBeforeMin: number;
  blackoutAfterMin: number;
  sizeCapWindowMin: number;
}

/** Work out the news restrictions in force at `now` for an asset group. */
export function computeNewsWindow(
  events: CalendarRow[],
  now: number,
  group: AssetGroup,
  cfg: NewsWindowConfig
): NewsWindow {
  let nearest: { event: CalendarRow; minutes: number } | null = null;
  let blackout = false;
  let sizeCap = false;

  for (const e of events) {
    if (!isMajorFor(e, group)) continue;
    const minutes = (e.t - now) / 60_000;
    if (minutes <= cfg.blackoutBeforeMin && minutes >= -cfg.blackoutAfterMin) {
      blackout = true;
    }
    if (minutes <= cfg.sizeCapWindowMin && minutes >= -cfg.blackoutAfterMin) {
      sizeCap = true;
    }
    if (minutes >= -cfg.blackoutAfterMin) {
      if (!nearest || Math.abs(minutes) < Math.abs(nearest.minutes)) {
        nearest = { event: e, minutes };
      }
    }
  }

  const relevant = nearest && (blackout || sizeCap) ? nearest : null;
  return {
    blackout,
    sizeCap,
    event: relevant?.event.title,
    minutesUntil: relevant ? Math.round(relevant.minutes) : undefined,
  };
}

/**
 * Times of day (CT) at which major US releases are usually published:
 * 08:30 ET data, 10:00 ET data, and the 14:00 ET Federal Reserve decision.
 */
const USUAL_RELEASE_MINUTES = [7 * 60 + 30, 9 * 60, 13 * 60];

/**
 * Without a calendar the engine cannot know whether today has a major
 * release, so it assumes one at each usual release time.
 */
export function fallbackNewsWindow(now: number, cfg: NewsWindowConfig): NewsWindow {
  const p = ctParts(now);
  if (p.weekday === 0 || p.weekday === 6) return { blackout: false, sizeCap: false };

  let blackout = false;
  let sizeCap = false;
  let nearest: number | undefined;
  for (const release of USUAL_RELEASE_MINUTES) {
    const minutes = release - p.minuteOfDay;
    if (minutes <= cfg.blackoutBeforeMin && minutes >= -cfg.blackoutAfterMin) blackout = true;
    if (minutes <= cfg.sizeCapWindowMin && minutes >= -cfg.blackoutAfterMin) {
      sizeCap = true;
      if (nearest === undefined || Math.abs(minutes) < Math.abs(nearest)) nearest = minutes;
    }
  }
  return {
    blackout,
    sizeCap,
    event: blackout || sizeCap ? "usual release time (economic calendar unavailable)" : undefined,
    minutesUntil: nearest,
  };
}

const NEWS_QUESTIONS = {
  relevant: {
    type: "noul",
    instructions:
      "This headline is likely to move US futures markets (equity index, crude oil or gold) within the next few hours.",
    criteria: {
      true: "Market-moving: monetary policy, major economic data, geopolitical shocks, large moves in rates, oil or the dollar",
      false: "Company-specific, opinion, personal finance, lifestyle, or old news",
    },
  },
  impact: {
    type: "score",
    instructions: "How large a market reaction should this headline cause?",
    criteria: [
      "None: no market reaction expected",
      "Minor: a small, brief reaction",
      "Moderate: a clear intraday move",
      "Major: a large move across markets",
    ],
  },
  direction: {
    type: "choice",
    instructions:
      "What is the likely effect on the price of the market this headline affects most? If it affects all markets at once, answer for US equity index futures.",
    criteria: {
      bullish: "Pushes that market higher",
      bearish: "Pushes that market lower",
      neutral: "No clear directional effect, or it is ambiguous",
    },
  },
  asset: {
    type: "choice",
    instructions: "Which market does this headline affect most directly?",
    criteria: {
      equity_index: "Stock index futures",
      energy: "Crude oil and energy",
      metals: "Gold and precious metals",
      crypto: "Bitcoin and other cryptocurrencies",
      rates: "Interest rates and bonds",
      fx: "Currencies",
      agriculture: "Grains and livestock",
      broad: "All markets at once",
      none: "No futures market in particular",
    },
  },
} satisfies Record<string, JevQuestion>;

export interface NewsContext {
  available: boolean;
  upcoming: { title: string; time: string; minutesUntil: number; impact: string }[];
  headlines: {
    title: string;
    source: string;
    impact: number;
    /** The market the headline affects most, and which way it pushes that market */
    market: string;
    direction: string;
    minutesAgo: number;
  }[];
}

export interface NewsServiceOptions {
  feeds?: FeedSource[];
  calendarUrl?: string;
  jevModel: string;
  maxClassifyPerCycle?: number;
  fetchImpl?: typeof fetch;
}

const UA = "Mozilla/5.0 (compatible; tickvision/1.0)";

export class NewsService {
  private readonly feeds: FeedSource[];
  private readonly calendarUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxClassify: number;
  lastHeadlineFetch = 0;
  lastCalendarFetch = 0;
  lastError: string | null = null;

  constructor(
    private journal: Journal,
    private ai: OpenRouterClient,
    private clock: Clock,
    private log: ScopedLogger,
    private opts: NewsServiceOptions
  ) {
    this.feeds = opts.feeds ?? DEFAULT_FEEDS;
    this.calendarUrl = opts.calendarUrl ?? CALENDAR_URL;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.maxClassify = opts.maxClassifyPerCycle ?? 25;
  }

  private async get(url: string): Promise<string> {
    const res = await this.fetchImpl(url, {
      headers: { "User-Agent": UA, Accept: "*/*" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  }

  async refreshCalendar(): Promise<number> {
    try {
      const events = parseCalendar(JSON.parse(await this.get(this.calendarUrl)));
      this.journal.upsertCalendar(events);
      this.lastCalendarFetch = this.clock.now();
      return events.length;
    } catch (e) {
      this.lastError = `Calendar: ${errorMessage(e)}`;
      this.log.warn("Economic calendar refresh failed", { error: errorMessage(e) });
      return 0;
    }
  }

  /** Pull every feed and store headlines not seen before. */
  async refreshHeadlines(): Promise<number> {
    const now = this.clock.now();
    let added = 0;
    let succeeded = 0;

    await Promise.all(
      this.feeds.map(async (feed) => {
        try {
          const items = parseFeed(await this.get(feed.url), now);
          succeeded++;
          for (const item of items) {
            if (now - item.t > 12 * 3_600_000) continue;
            const isNew = this.journal.insertNews({
              id: headlineId(item.title),
              t: item.t,
              source: feed.name,
              title: item.title,
              url: item.url ?? undefined,
            });
            if (isNew) added++;
          }
        } catch (e) {
          this.log.debug(`Feed ${feed.name} failed`, { error: errorMessage(e) });
        }
      })
    );

    if (succeeded > 0) this.lastHeadlineFetch = now;
    else this.lastError = "All news feeds failed";
    return added;
  }

  /** Classify stored headlines that have not been scored yet. */
  async classifyPending(): Promise<number> {
    if (!this.ai.status().available) return 0;
    const now = this.clock.now();
    const pending = this.journal.unclassifiedNews(now - 6 * 3_600_000, this.maxClassify);
    let done = 0;

    for (const h of pending) {
      const res = await this.ai.decide({
        model: this.opts.jevModel,
        state: {
          headline: h.title,
          source: h.source,
          minutes_ago: Math.round((now - h.t) / 60_000),
        },
        questions: NEWS_QUESTIONS,
        purpose: "news",
      });
      if (!res.ok) {
        // Most likely budget or an outage; try again next cycle.
        this.log.debug("Headline classification stopped", { error: res.error });
        break;
      }
      const a = res.value.answers;
      this.journal.classifyNews(h.id, {
        relevance: a.relevant.noul,
        impact: a.impact.score,
        direction: a.direction.choice,
        assets: [a.asset.choice],
      });
      done++;
    }
    return done;
  }

  newsWindow(now: number, group: AssetGroup, cfg: NewsWindowConfig): NewsWindow {
    if (!this.calendarFresh(now)) return fallbackNewsWindow(now, cfg);
    const events = this.journal.calendarBetween(
      now - cfg.blackoutAfterMin * 60_000,
      now + Math.max(cfg.sizeCapWindowMin, cfg.blackoutBeforeMin) * 60_000
    );
    return computeNewsWindow(events, now, group, cfg);
  }

  /** Whether the calendar is fresh enough for its absence of events to mean anything. */
  calendarFresh(now: number): boolean {
    return this.lastCalendarFetch > 0 && now - this.lastCalendarFetch < 36 * 3_600_000;
  }

  context(now: number, group?: AssetGroup): NewsContext {
    const upcoming = this.journal
      .calendarBetween(now - 15 * 60_000, now + 6 * 3_600_000)
      .filter((e) => e.country === "USD" && e.impact !== "Low" && e.impact !== "Holiday")
      .slice(0, 8)
      .map((e) => ({
        title: e.title,
        time: `${ctTimeString(e.t)} CT`,
        minutesUntil: Math.round((e.t - now) / 60_000),
        impact: e.impact,
      }));

    const headlines = this.journal
      .recentNews(now - 4 * 3_600_000, 40, 0.5)
      .filter(
        (n: NewsRow) =>
          !group ||
          n.assets.length === 0 ||
          n.assets.includes(group) ||
          n.assets.includes("broad") ||
          n.assets.includes("rates")
      )
      .sort((a, b) => (b.impact ?? 0) - (a.impact ?? 0))
      .slice(0, 5)
      .map((n) => ({
        title: n.title,
        source: n.source,
        impact: Number((n.impact ?? 0).toFixed(1)),
        market: n.assets[0] ?? "broad",
        direction: n.direction ?? "neutral",
        minutesAgo: Math.round((now - n.t) / 60_000),
      }));

    return { available: this.calendarFresh(now), upcoming, headlines };
  }
}
