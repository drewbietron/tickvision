import { describe, expect, it } from "bun:test";
import {
  ctParts,
  ctTimeString,
  isTradableTime,
  minutesToHardClose,
  parseHm,
  sessionAt,
  sessionBucket,
  sessionFor,
  tradingDay,
  type SessionRules,
} from "./time";

const rules: SessionRules = {
  hardCloseMin: 15 * 60 + 10,
  holidays: new Set(["2026-11-26"]),
};

// 2026-09-29 is a Tuesday. CDT is UTC-5, so 14:30Z is 09:30 CT.
const utc = (iso: string) => Date.parse(iso);

describe("Central Time conversion", () => {
  it("converts during daylight time (UTC-5)", () => {
    const p = ctParts(utc("2026-09-29T14:30:00Z"));
    expect(p.hour).toBe(9);
    expect(p.minute).toBe(30);
    expect(p.weekday).toBe(2);
    expect(p.day).toBe(29);
  });

  it("converts during standard time (UTC-6)", () => {
    const p = ctParts(utc("2026-12-15T14:30:00Z"));
    expect(p.hour).toBe(8);
    expect(p.minute).toBe(30);
  });

  it("handles the date rolling back across midnight UTC", () => {
    const p = ctParts(utc("2026-09-30T02:00:00Z"));
    expect(p.day).toBe(29);
    expect(p.hour).toBe(21);
  });

  it("formats HH:MM", () => {
    expect(ctTimeString(utc("2026-09-29T14:05:00Z"))).toBe("09:05");
  });

  it("parses HH:MM and rejects garbage", () => {
    expect(parseHm("15:10")).toBe(910);
    expect(() => parseHm("25:00")).toThrow();
    expect(() => parseHm("noon")).toThrow();
  });
});

describe("tradingDay", () => {
  it("is the same date during the day session", () => {
    expect(tradingDay(utc("2026-09-29T14:30:00Z"))).toBe("2026-09-29");
  });

  it("rolls to the next date at the 17:00 CT open", () => {
    expect(tradingDay(utc("2026-09-29T21:59:00Z"))).toBe("2026-09-29"); // 16:59 CT
    expect(tradingDay(utc("2026-09-29T22:00:00Z"))).toBe("2026-09-30"); // 17:00 CT
  });

  it("assigns Sunday evening to Monday", () => {
    // Sunday 2026-09-27 18:00 CT
    expect(tradingDay(utc("2026-09-27T23:00:00Z"))).toBe("2026-09-28");
  });

  it("rolls correctly on the 25-hour day when clocks fall back", () => {
    // DST ends Sunday 2026-11-01. Sunday 18:00 CST = Monday 00:00Z.
    expect(tradingDay(utc("2026-11-02T00:00:00Z"))).toBe("2026-11-02");
    // Saturday 2026-10-31 18:00 CDT, the evening before the change
    expect(tradingDay(utc("2026-10-31T23:00:00Z"))).toBe("2026-11-01");
  });

  it("rolls correctly on the 23-hour day when clocks spring forward", () => {
    // DST begins Sunday 2027-03-14. Saturday 18:00 CST = Sunday 00:00Z.
    expect(tradingDay(utc("2027-03-14T00:00:00Z"))).toBe("2027-03-14");
  });
});

describe("isTradableTime", () => {
  it("allows the day session before the hard close", () => {
    expect(isTradableTime(utc("2026-09-29T14:30:00Z"), rules)).toBe(true); // 09:30
    expect(isTradableTime(utc("2026-09-29T20:09:00Z"), rules)).toBe(true); // 15:09
  });

  it("blocks from the hard close until the evening open", () => {
    expect(isTradableTime(utc("2026-09-29T20:10:00Z"), rules)).toBe(false); // 15:10
    expect(isTradableTime(utc("2026-09-29T21:30:00Z"), rules)).toBe(false); // 16:30
    expect(isTradableTime(utc("2026-09-29T22:00:00Z"), rules)).toBe(true); // 17:00
  });

  it("blocks Friday evening and all of Saturday", () => {
    expect(isTradableTime(utc("2026-10-02T22:30:00Z"), rules)).toBe(false); // Fri 17:30
    expect(isTradableTime(utc("2026-10-03T15:00:00Z"), rules)).toBe(false); // Sat
  });

  it("allows Sunday only from the evening open", () => {
    expect(isTradableTime(utc("2026-09-27T15:00:00Z"), rules)).toBe(false); // Sun 10:00
    expect(isTradableTime(utc("2026-09-27T22:00:00Z"), rules)).toBe(true); // Sun 17:00
  });

  it("stands down for a whole holiday trading day, including the prior evening", () => {
    expect(isTradableTime(utc("2026-11-26T15:30:00Z"), rules)).toBe(false);
    // Wednesday evening belongs to Thursday's (holiday) trading day
    expect(isTradableTime(utc("2026-11-26T00:00:00Z"), rules)).toBe(false);
  });
});

describe("minutesToHardClose", () => {
  it("counts down within the day session", () => {
    expect(minutesToHardClose(utc("2026-09-29T19:10:00Z"), rules)).toBe(60); // 14:10
  });

  it("spans midnight from the evening session", () => {
    // 17:00 CT -> 15:10 CT next day = 22h10m
    expect(minutesToHardClose(utc("2026-09-29T22:00:00Z"), rules)).toBe(1330);
  });

  it("is zero when the market is closed", () => {
    expect(minutesToHardClose(utc("2026-09-29T21:00:00Z"), rules)).toBe(0);
  });
});

describe("sessionBucket", () => {
  it("labels the parts of the trading day", () => {
    expect(sessionBucket(utc("2026-09-29T23:00:00Z"))).toBe("asia"); // 18:00
    expect(sessionBucket(utc("2026-09-29T08:00:00Z"))).toBe("europe"); // 03:00
    expect(sessionBucket(utc("2026-09-29T13:00:00Z"))).toBe("premarket"); // 08:00
    expect(sessionBucket(utc("2026-09-29T14:00:00Z"))).toBe("rth_open"); // 09:00
    expect(sessionBucket(utc("2026-09-29T16:00:00Z"))).toBe("rth_mid"); // 11:00
    expect(sessionBucket(utc("2026-09-29T19:00:00Z"))).toBe("rth_close"); // 14:00
    expect(sessionBucket(utc("2026-09-29T21:00:00Z"))).toBe("closed"); // 16:00
  });
});

describe("a market with its own hours", () => {
  // Grains: a day session from 08:30, flat by 13:15 CT.
  const grains = sessionFor(rules, { openMin: 8 * 60 + 30, hardCloseMin: 13 * 60 + 15 });

  it("may be held only inside them, Monday to Friday", () => {
    expect(isTradableTime(utc("2026-09-29T13:29:00Z"), grains)).toBe(false); // 08:29 CT
    expect(isTradableTime(utc("2026-09-29T13:30:00Z"), grains)).toBe(true); // 08:30 CT
    expect(isTradableTime(utc("2026-09-29T18:14:00Z"), grains)).toBe(true); // 13:14 CT
    expect(isTradableTime(utc("2026-09-29T18:15:00Z"), grains)).toBe(false); // 13:15 CT
    // The overnight session trades, but is not one the system holds through
    expect(isTradableTime(utc("2026-09-29T08:00:00Z"), grains)).toBe(false); // 03:00 CT
    expect(isTradableTime(utc("2026-09-28T01:00:00Z"), grains)).toBe(false); // Sunday 20:00 CT
    expect(isTradableTime(utc("2026-10-03T15:00:00Z"), grains)).toBe(false); // Saturday
    // The account's own hours are untouched
    expect(isTradableTime(utc("2026-09-29T08:00:00Z"), rules)).toBe(true);
  });

  it("counts minutes to its own close, and stands down on a holiday", () => {
    expect(minutesToHardClose(utc("2026-09-29T17:15:00Z"), grains)).toBe(60); // 12:15 CT
    expect(minutesToHardClose(utc("2026-09-29T19:00:00Z"), grains)).toBe(0); // 14:00 CT, closed
    expect(sessionAt(utc("2026-09-29T17:15:00Z"), grains)).toEqual({ day: "2026-09-29", tradable: true, minutesToClose: 60 });
    expect(sessionAt(utc("2026-09-29T08:00:00Z"), grains).tradable).toBe(false);
    expect(isTradableTime(utc("2026-11-26T16:00:00Z"), grains)).toBe(false); // Thanksgiving, 10:00 CT
  });

  it("never closes later than the account does, and leaves a round-the-clock market as it is", () => {
    const early: SessionRules = { hardCloseMin: 12 * 60, holidays: new Set() };
    expect(sessionFor(early, { openMin: 8 * 60 + 30, hardCloseMin: 13 * 60 + 15 }).hardCloseMin).toBe(12 * 60);
    expect(sessionFor(rules, undefined)).toBe(rules);
  });
});
