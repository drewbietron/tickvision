import { beforeEach, describe, expect, it } from "bun:test";
import type {
  ApiResponse,
  MarketHubSubscriptionOptions,
  RealTimeEventHandlers,
  RetrieveBarsRequest,
  RetrieveBarsResponse,
} from "../clients/projectx";
import { SimClock } from "../core/clock";
import { getInstrument } from "../core/instruments";
import { Logger } from "../core/logger";
import type { InstrumentSpec } from "../core/types";
import { ProjectXFeed, type ProjectXData } from "./feed";

const NOW = Date.parse("2026-09-29T15:00:00Z");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RATE_WINDOW_FOR_TEST = 30_000;

/** A gateway whose quote stream can be dropped, and can refuse to come back. */
class FakeData implements ProjectXData {
  handlers: RealTimeEventHandlers = {};
  connects = 0;
  disconnects = 0;
  connectResult = true;
  bars: RetrieveBarsResponse["bars"] = [];
  subscribedTrades: boolean | undefined;

  async ensureAuthenticated() {
    return true;
  }
  async retrieveBars(_p: RetrieveBarsRequest): Promise<ApiResponse<RetrieveBarsResponse>> {
    return { success: true, status: 200, data: { bars: this.bars, success: true, errorCode: 0, errorMessage: null } };
  }
  setRealTimeEventHandlers(h: RealTimeEventHandlers) {
    this.handlers = h;
  }
  async connectMarketHub(o: MarketHubSubscriptionOptions) {
    this.subscribedTrades = o.subscribeTrades;
    this.connects++;
    return this.connectResult;
  }
  async disconnectMarketHub() {
    this.disconnects++;
  }
}

describe("ProjectXFeed quote stream", () => {
  let fx: FakeData;
  let feed: ProjectXFeed;
  const log = new Logger(new SimClock(NOW), "error", true).scope("feed");

  beforeEach(() => {
    fx = new FakeData();
    const instruments = new Map<string, InstrumentSpec>([
      ["NQ", { ...getInstrument("NQ"), contractId: "CON.F.US.MNQ.Z26" }],
    ]);
    feed = new ProjectXFeed(
      fx,
      instruments,
      new SimClock(NOW),
      { hardCloseMin: 15 * 60 + 10, holidays: new Set() },
      log,
      { streamRetryMs: 5 }
    );
  });

  it("brings a dropped stream back on its own", async () => {
    expect((await feed.start({ onBar() {}, onPrice() {} })).ok).toBe(true);
    expect(fx.connects).toBe(1);
    expect(feed.status().streaming).toBe(true);

    // SignalR has given up: the hub reports a final close.
    fx.handlers.onDisconnected?.();
    expect(feed.status().streaming).toBe(false);
    expect(feed.status().connected).toBe(true); // bars still poll

    await sleep(40);
    expect(fx.disconnects).toBe(1);
    expect(fx.connects).toBe(2);
    expect(feed.status().streaming).toBe(true);
    await feed.stop();
  });

  it("keeps trying, waiting longer each time, while the stream refuses to connect", async () => {
    fx.connectResult = false;
    await feed.start({ onBar() {}, onPrice() {} });
    expect(feed.status().streaming).toBe(false);
    // Waits of 5, 10, 20 ms: three more attempts within about 60 ms
    await sleep(60);
    expect(fx.connects).toBeGreaterThanOrEqual(3);
    const before = fx.connects;

    fx.connectResult = true;
    await sleep(100);
    expect(feed.status().streaming).toBe(true);
    // and once it is back, it stops trying
    const settled = fx.connects;
    await sleep(60);
    expect(fx.connects).toBe(settled);
    expect(settled).toBeGreaterThan(before);
    await feed.stop();
  });

  it("stops trying when the feed is stopped", async () => {
    await feed.start({ onBar() {}, onPrice() {} });
    fx.handlers.onDisconnected?.();
    await feed.stop();
    await sleep(40);
    expect(fx.connects).toBe(1);
    expect(feed.status().streaming).toBe(false);
  });
});

describe("ProjectXFeed order flow", () => {
  const log = new Logger(new SimClock(NOW), "error", true).scope("feed");
  const MINUTE = 60_000;
  const barAt = (t: number, v: number) => ({ t: new Date(t).toISOString(), o: 20000, h: 20001, l: 19999, c: 20000.5, v });

  function setup() {
    const fx = new FakeData();
    const clock = new SimClock(NOW - 5 * MINUTE);
    const feed = new ProjectXFeed(
      fx,
      new Map<string, InstrumentSpec>([["NQ", { ...getInstrument("NQ"), contractId: "CON.F.US.MNQ.Z26" }]]),
      clock,
      { hardCloseMin: 15 * 60 + 10, holidays: new Set() },
      log,
      { pollIntervalMs: 3_600_000 }
    );
    return { fx, clock, feed };
  }

  it("subscribes to trades and puts each whole minute's buying and selling on its bar", async () => {
    const { fx, clock, feed } = setup();
    const got: { bv?: number; sv?: number; v: number }[] = [];
    await feed.start({ onBar: (_s, b) => void got.push(b), onPrice() {} });
    expect(fx.subscribedTrades).toBe(true);

    const minute = NOW - 2 * MINUTE;
    const at = (s: number) => new Date(minute + s * 1000).toISOString();
    fx.handlers.onTrade?.("CON.F.US.MNQ.Z26", [
      { price: 20000, volume: 7, type: 0, timestamp: at(3) },
      { price: 20000, volume: 3, type: 1, timestamp: at(40) },
    ] as never);
    clock.set(NOW);
    fx.bars = [barAt(minute, 10)];
    await feed.poll();
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ v: 10, bv: 7, sv: 3 });
    await feed.stop();
  });

  it("puts nothing on a bar for a minute the stream missed", async () => {
    const { fx, clock, feed } = setup();
    const got: { bv?: number }[] = [];
    await feed.start({ onBar: (_s, b) => void got.push(b), onPrice() {} });
    fx.handlers.onDisconnected?.();
    clock.set(NOW);
    fx.bars = [barAt(NOW - 2 * MINUTE, 10)];
    await feed.poll();
    expect(got).toHaveLength(1);
    expect(got[0]?.bv).toBeUndefined();
    await feed.stop();
  });
});

describe("ProjectXFeed bar requests", () => {
  const log = new Logger(new SimClock(NOW), "error", true).scope("feed");
  const build = (fx: FakeData, waits: number[]) =>
    new ProjectXFeed(
      fx,
      new Map<string, InstrumentSpec>([["NQ", { ...getInstrument("NQ"), contractId: "CON.F.US.MNQ.Z26" }]]),
      new SimClock(NOW),
      { hardCloseMin: 15 * 60 + 10, holidays: new Set() },
      log,
      { streamQuotes: false, sleep: async (ms) => { waits.push(ms); } }
    );

  it("keeps bar requests under the gateway's limit of 50 in 30 seconds", async () => {
    const fx = new FakeData();
    const waits: number[] = [];
    const feed = build(fx, waits);
    for (let i = 0; i < 45; i++) await feed.contractHistory("CON.F.US.MNQ.Z26", "5m", NOW - 60_000, NOW);
    expect(waits).toHaveLength(0);
    for (let i = 0; i < 5; i++) await feed.contractHistory("CON.F.US.MNQ.Z26", "5m", NOW - 60_000, NOW);
    // The fake wait does not pass time, so each request past the limit asks to wait out the window
    expect(waits).toHaveLength(5);
    for (const w of waits) {
      expect(w).toBeGreaterThan(0);
      expect(w).toBeLessThanOrEqual(RATE_WINDOW_FOR_TEST + 50);
    }
  });

  it("tries a refused bar request again after a pause, and keeps the bars", async () => {
    class Refusing extends FakeData {
      refusals = 2;
      calls = 0;
      override async retrieveBars(p: RetrieveBarsRequest): Promise<ApiResponse<RetrieveBarsResponse>> {
        this.calls++;
        if (this.refusals-- > 0) return { success: false, status: 429, error: "ProjectX API Error: HTTP 429: Too Many Requests" };
        return super.retrieveBars(p);
      }
    }
    const fx = new Refusing();
    fx.bars = [{ t: new Date(NOW - 600_000).toISOString(), o: 100, h: 101, l: 99, c: 100.5, v: 10 }];
    const waits: number[] = [];
    const feed = build(fx, waits);
    const res = await feed.contractHistory("CON.F.US.MNQ.Z26", "5m", NOW - 3_600_000, NOW);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value).toHaveLength(1);
    expect(fx.calls).toBe(3);
    expect(waits).toEqual([3000, 6000]);
  });
});
