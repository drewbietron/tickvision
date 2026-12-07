import { describe, expect, it } from "bun:test";
import { BARS_STALE_MS, GRACE_MS, healthOf, type HealthInput } from "./health";

const NOW = Date.parse("2026-09-29T15:00:00Z");
const MIN = 60_000;

const well = (over: Partial<HealthInput> = {}): HealthInput => ({
  now: NOW,
  startedAt: NOW - 60 * MIN,
  sessionOpenForMs: 4 * 60 * MIN,
  feed: { connected: true, streaming: true, lastBarAt: { MNQ: NOW - 2 * MIN, MES: NOW - 2 * MIN } },
  broker: { connected: true },
  ...over,
});

describe("health", () => {
  it("is well when everything is connected and bars are fresh", () => {
    expect(healthOf(well())).toEqual({ ok: true, problems: [], warnings: [] });
  });

  it("fails when the feed or the broker is disconnected", () => {
    expect(healthOf(well({ feed: { ...well().feed, connected: false } })).problems).toEqual(["Feed disconnected"]);
    expect(healthOf(well({ broker: { connected: false } })).problems).toEqual(["Broker disconnected"]);
  });

  it("fails when no bar has arrived for ten minutes during the session", () => {
    const stale = well({ feed: { ...well().feed, lastBarAt: { MNQ: NOW - 12 * MIN, MES: NOW - 30 * MIN } } });
    const h = healthOf(stale);
    expect(h.ok).toBe(false);
    expect(h.problems).toEqual(["No bars for 12 minutes during the session"]);
    expect(healthOf(well({ feed: { ...well().feed, lastBarAt: {} } })).problems).toEqual([
      "No bars received during the session",
    ]);
  });

  it("does not expect bars while the venue is closed, or just after it opens", () => {
    const old = { MNQ: NOW - 3 * 60 * MIN };
    expect(healthOf(well({ sessionOpenForMs: null, feed: { ...well().feed, lastBarAt: old } })).ok).toBe(true);
    expect(healthOf(well({ sessionOpenForMs: 5 * MIN, feed: { ...well().feed, lastBarAt: old } })).ok).toBe(true);
    expect(healthOf(well({ sessionOpenForMs: BARS_STALE_MS + MIN, feed: { ...well().feed, lastBarAt: old } })).ok).toBe(false);
  });

  it("gives a freshly started engine time before judging it", () => {
    const young = well({
      startedAt: NOW - GRACE_MS + MIN,
      feed: { connected: false, streaming: false, lastBarAt: {} },
      broker: { connected: false },
    });
    const h = healthOf(young);
    expect(h.ok).toBe(true);
    expect(h.warnings).toEqual(["Quote stream down; running on one-minute bars"]);
  });

  it("only warns about the quote stream, since the engine runs on bars without it", () => {
    const h = healthOf(well({ feed: { ...well().feed, streaming: false } }));
    expect(h.ok).toBe(true);
    expect(h.warnings).toHaveLength(1);
  });
});
