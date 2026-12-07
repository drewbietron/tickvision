/**
 * Exchange-time utilities. CME futures and all Topstep rules are defined in
 * Central Time (America/Chicago), so every session decision is made in CT.
 */

const CT_ZONE = "America/Chicago";

const fmt = new Intl.DateTimeFormat("en-US", {
  timeZone: CT_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

// UTC offset only changes at DST boundaries, so cache it per UTC hour.
const offsetCache = new Map<number, number>();

/** Offset in ms such that (utcMs + offset) read as UTC gives CT wall time. */
export function ctOffsetMs(ms: number): number {
  const bucket = Math.floor(ms / 3_600_000);
  const cached = offsetCache.get(bucket);
  if (cached !== undefined) return cached;

  const parts = fmt.formatToParts(new Date(bucket * 3_600_000));
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second")
  );
  const offset = asUtc - bucket * 3_600_000;
  if (offsetCache.size > 50_000) offsetCache.clear();
  offsetCache.set(bucket, offset);
  return offset;
}

export interface CtParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = Sunday ... 6 = Saturday */
  weekday: number;
  /** Minutes since CT midnight */
  minuteOfDay: number;
}

export function ctParts(ms: number): CtParts {
  const d = new Date(ms + ctOffsetMs(ms));
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour,
    minute,
    second: d.getUTCSeconds(),
    weekday: d.getUTCDay(),
    minuteOfDay: hour * 60 + minute,
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

export function ctDateString(ms: number): string {
  const p = ctParts(ms);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function ctTimeString(ms: number): string {
  const p = ctParts(ms);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/** Parse "HH:MM" into minutes since midnight. */
export function parseHm(hm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hm.trim());
  if (!m) throw new Error(`Invalid time "${hm}", expected HH:MM`);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) throw new Error(`Invalid time "${hm}"`);
  return h * 60 + min;
}

/** Globex session opens 17:00 CT; that instant starts the next trading day. */
export const SESSION_OPEN_MIN = 17 * 60;
/** Equity index regular trading hours, CT */
export const RTH_OPEN_MIN = 8 * 60 + 30;
export const RTH_CLOSE_MIN = 15 * 60;

/**
 * Trading day a timestamp belongs to, as YYYY-MM-DD. A trading day runs from
 * 17:00 CT the prior calendar day until the close, so Sunday evening trades
 * belong to Monday.
 */
export function tradingDay(ms: number): string {
  const p = ctParts(ms);
  if (p.minuteOfDay >= SESSION_OPEN_MIN) {
    // Jump to around noon of the next calendar day; landing mid-day keeps the
    // result correct across the 23h/25h days at DST changes.
    return ctDateString(ms - p.minuteOfDay * 60_000 + 36 * 3_600_000);
  }
  return ctDateString(ms);
}

/** Minutes elapsed since the 17:00 CT session open (0..1439). */
export function minutesSinceSessionOpen(ms: number): number {
  const m = ctParts(ms).minuteOfDay;
  return m >= SESSION_OPEN_MIN
    ? m - SESSION_OPEN_MIN
    : m + (24 * 60 - SESSION_OPEN_MIN);
}

export type SessionBucket =
  | "asia"
  | "europe"
  | "premarket"
  | "rth_open"
  | "rth_mid"
  | "rth_close"
  | "closed";

/** Coarse time-of-day bucket, used as learning context. */
export function sessionBucket(ms: number): SessionBucket {
  const m = ctParts(ms).minuteOfDay;
  if (m >= SESSION_OPEN_MIN || m < 60) return "asia";
  if (m < 7 * 60) return "europe";
  if (m < RTH_OPEN_MIN) return "premarket";
  if (m < 10 * 60) return "rth_open";
  if (m < 13 * 60) return "rth_mid";
  if (m < RTH_CLOSE_MIN) return "rth_close";
  return "closed";
}

export interface SessionRules {
  /** Last minute-of-day (CT) at which positions may be held, e.g. 15:10 */
  hardCloseMin: number;
  /** Trading days (YYYY-MM-DD) on which the system does not trade at all */
  holidays: Set<string>;
  /**
   * Set for a market held by day only: positions may be held from this
   * minute-of-day (CT) to the hard close, Monday to Friday, and at no other
   * time. The grains and livestock are such markets.
   */
  openMin?: number;
}

/** The hours a market keeps when they are shorter than the account's: a day session, in minutes of the day (CT) */
export interface MarketHours {
  openMin: number;
  hardCloseMin: number;
}

/**
 * The session rules for one market: the account's, narrowed to the market's
 * own hours where it keeps them. Its close is never later than the
 * account's.
 */
export function sessionFor(rules: SessionRules, hours: MarketHours | undefined): SessionRules {
  if (!hours) return rules;
  return { ...rules, openMin: hours.openMin, hardCloseMin: Math.min(rules.hardCloseMin, hours.hardCloseMin) };
}

/**
 * Whether the venue permits holding a position at this instant:
 * Sunday 17:00 CT through Friday hardClose, excluding the daily
 * hardClose-17:00 window and configured holidays.
 */
export function isTradableTime(ms: number, rules: SessionRules): boolean {
  const p = ctParts(ms);
  const m = p.minuteOfDay;
  if (rules.holidays.has(tradingDay(ms))) return false;
  if (rules.openMin !== undefined) {
    return p.weekday >= 1 && p.weekday <= 5 && m >= rules.openMin && m < rules.hardCloseMin;
  }

  const inEvening = m >= SESSION_OPEN_MIN;
  const inDay = m < rules.hardCloseMin;

  switch (p.weekday) {
    case 6: // Saturday
      return false;
    case 0: // Sunday: only the evening session
      return inEvening;
    case 5: // Friday: no evening session
      return inDay;
    default:
      return inDay || inEvening;
  }
}

/**
 * The session's answers about one instant, from a single reading of the
 * clock: its trading day, whether a position may be held, and the minutes
 * to the hard close. What the calendar of a long history asks for every bar.
 */
export function sessionAt(ms: number, rules: SessionRules): { day: string; tradable: boolean; minutesToClose: number } {
  const p = ctParts(ms);
  const m = p.minuteOfDay;
  // Sunday evening trades belong to Monday: the next calendar day.
  const day =
    m >= SESSION_OPEN_MIN
      ? isoDay(Date.UTC(p.year, p.month - 1, p.day + 1))
      : `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  let tradable: boolean;
  if (rules.holidays.has(day)) tradable = false;
  else if (rules.openMin !== undefined) {
    tradable = p.weekday >= 1 && p.weekday <= 5 && m >= rules.openMin && m < rules.hardCloseMin;
  } else {
    const inEvening = m >= SESSION_OPEN_MIN;
    const inDay = m < rules.hardCloseMin;
    tradable = p.weekday === 6 ? false : p.weekday === 0 ? inEvening : p.weekday === 5 ? inDay : inDay || inEvening;
  }
  const minutesToClose = !tradable ? 0 : m >= SESSION_OPEN_MIN ? 24 * 60 - m + rules.hardCloseMin : rules.hardCloseMin - m;
  return { day, tradable, minutesToClose };
}

const isoDay = (utcMs: number): string => new Date(utcMs).toISOString().slice(0, 10);

/**
 * Minutes until the hard close for the trading day containing `ms`.
 * Returns 0 when outside tradable time.
 */
export function minutesToHardClose(ms: number, rules: SessionRules): number {
  if (!isTradableTime(ms, rules)) return 0;
  const m = ctParts(ms).minuteOfDay;
  return m >= SESSION_OPEN_MIN
    ? 24 * 60 - m + rules.hardCloseMin
    : rules.hardCloseMin - m;
}

/**
 * CME holidays on which the system stands down entirely. Several of these are
 * shortened sessions rather than full closures; skipping the whole day is the
 * conservative choice since early-close times vary by product.
 */
export const DEFAULT_HOLIDAYS: string[] = [
  "2026-11-26", // Thanksgiving
  "2026-11-27", // Day after Thanksgiving (early close)
  "2026-12-24", // Christmas Eve (early close)
  "2026-12-25", // Christmas
  "2027-01-01", // New Year's Day
  "2027-01-18", // Martin Luther King Jr. Day
  "2027-02-15", // Presidents Day
  "2027-03-26", // Good Friday
  "2027-05-31", // Memorial Day
  "2027-06-18", // Juneteenth (observed)
  "2027-07-05", // Independence Day (observed)
  "2027-09-06", // Labor Day
  "2027-11-25", // Thanksgiving
  "2027-11-26", // Day after Thanksgiving (early close)
  "2027-12-24", // Christmas (observed)
];
