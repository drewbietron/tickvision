/**
 * Market data feeds. The engine consumes one-minute bars and live prices
 * through the MarketFeed interface and does not care where they come from.
 */

import type {
  ApiResponse,
  RealTimeEventHandlers,
  RealTimeQuote,
  RetrieveBarsRequest,
  RetrieveBarsResponse,
  MarketHubSubscriptionOptions,
} from "../clients/projectx";
import type { Clock, SimClock } from "../core/clock";
import { errorMessage, type ScopedLogger } from "../core/logger";
import { isTradableTime, type SessionRules } from "../core/time";
import { previousContracts, type ContractBars } from "./continuous";
import {
  err,
  ok,
  TIMEFRAME_MS,
  type Bar,
  type InstrumentSpec,
  type Result,
  type Timeframe,
} from "../core/types";
import { resample } from "./bars";
import { OrderFlow, parseTrades } from "./flow";

export interface FeedHandlers {
  /** A closed one-minute bar. Awaited, so bars are processed strictly in order. */
  onBar(symbol: string, bar: Bar): Promise<void> | void;
  onPrice(symbol: string, price: number, t: number): void;
}

export interface FeedStatus {
  kind: string;
  connected: boolean;
  detail: string;
  /** True when the data is simulated rather than from a market */
  simulated: boolean;
  lastBarAt: Record<string, number>;
  streaming: boolean;
}

export interface MarketFeed {
  start(handlers: FeedHandlers): Promise<Result<void>>;
  stop(): Promise<void>;
  status(): FeedStatus;
  /**
   * Historical bars by contract, the one in use first, each oldest bar
   * first. A window longer than a week brings the earlier contracts too,
   * unless `earlier` is false, so the market's history can be joined across
   * its rolls (see history.ts).
   */
  history(
    symbol: string,
    tf: Timeframe,
    from: number,
    to: number,
    earlier?: boolean
  ): Promise<Result<ContractBars[]>>;
  /** One contract's bars, oldest first */
  contractHistory(contractId: string, tf: Timeframe, from: number, to: number): Promise<Result<Bar[]>>;
}

// ---------------------------------------------------------------------------
// ProjectX
// ---------------------------------------------------------------------------

/** The subset of the ProjectX client the feed uses. */
export interface ProjectXData {
  ensureAuthenticated(): Promise<boolean>;
  retrieveBars(params: RetrieveBarsRequest): Promise<ApiResponse<RetrieveBarsResponse>>;
  setRealTimeEventHandlers(handlers: RealTimeEventHandlers): void;
  connectMarketHub(options: MarketHubSubscriptionOptions): Promise<boolean>;
  disconnectMarketHub(): Promise<void>;
}

const UNIT_MINUTE = 2;
const MAX_BARS = 20_000;
/** SignalR gives up reconnecting after a few tries. The feed tries again this often, doubling up to the cap. */
const STREAM_RETRY_MS = 60_000;
const STREAM_RETRY_MAX_MS = 10 * 60_000;
/** Windows longer than this are built across contract rolls */
const STITCH_ABOVE_MS = 8 * 86_400_000;
/** Calendar months looked back for earlier contracts: enough for six months of history */
const EARLIER_CONTRACTS = 7;
/**
 * The gateway allows 50 bar requests in 30 seconds. Requests are paced to
 * stay under it; one it refuses anyway is tried again after this pause,
 * times the refusals so far.
 */
const RATE_LIMIT_REQUESTS = 45;
const RATE_WINDOW_MS = 30_000;
const RATE_LIMIT_PAUSE_MS = 3000;

const TF_MINUTES: Record<Timeframe, number> = { "1m": 1, "5m": 5, "15m": 15, "1h": 60 };

/** The contract an instrument's prices are read from: its market's, or its own. */
export function dataContract(spec: InstrumentSpec): string | undefined {
  return spec.dataContractId ?? spec.contractId;
}

export interface ProjectXFeedOptions {
  pollIntervalMs?: number;
  /** Seconds after the minute to poll, leaving the server time to publish the bar */
  pollOffsetMs?: number;
  streamQuotes?: boolean;
  /** First wait before trying a dropped quote stream again; doubles up to ten minutes */
  streamRetryMs?: number;
  /** Count buying and selling from the trade stream onto the bars; on unless false */
  orderFlow?: boolean;
  /** How to wait, for tests */
  sleep?: (ms: number) => Promise<void>;
}

export class ProjectXFeed implements MarketFeed {
  private handlers: FeedHandlers | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private connected = false;
  private streaming = false;
  private streamRetry: ReturnType<typeof setTimeout> | null = null;
  private streamRetryMs = 0;
  private detail = "Not started";
  /** Newest closed bar handed on, by contract */
  private lastBar = new Map<string, number>();
  /** The instruments reading each contract's prices: a micro reads its mini */
  private contractSymbols = new Map<string, string[]>();
  /** Set once it is known whether bar timestamps mark the open or the close */
  private stampsAreCloseTimes: boolean | null = null;
  private readonly flow: OrderFlow | null;
  private sawTrades = false;
  private polling = false;
  /** When the recent bar requests went out, by the wall clock the gateway counts by */
  private requestTimes: number[] = [];

  constructor(
    private client: ProjectXData,
    private instruments: Map<string, InstrumentSpec>,
    private clock: Clock,
    private session: SessionRules,
    private log: ScopedLogger,
    private opts: ProjectXFeedOptions = {}
  ) {
    this.flow = opts.orderFlow === false || opts.streamQuotes === false ? null : new OrderFlow();
  }

  private sleep(ms: number): Promise<void> {
    return this.opts.sleep ? this.opts.sleep(ms) : new Promise((r) => setTimeout(r, ms));
  }

  /** Waits until one more bar request fits under the gateway's limit, then counts it. */
  private async pace(): Promise<void> {
    const now = Date.now();
    this.requestTimes = this.requestTimes.filter((t) => now - t < RATE_WINDOW_MS);
    if (this.requestTimes.length >= RATE_LIMIT_REQUESTS) {
      await this.sleep(RATE_WINDOW_MS - (now - (this.requestTimes[0] as number)) + 50);
    }
    this.requestTimes.push(Date.now());
  }

  private parse(raw: RetrieveBarsResponse["bars"], barMs: number): Bar[] {
    const bars: Bar[] = [];
    for (const b of raw ?? []) {
      const t = Date.parse(b.t);
      if (!Number.isFinite(t)) continue;
      if (![b.o, b.h, b.l, b.c].every((x) => Number.isFinite(x) && x > 0)) continue;
      bars.push({
        t: this.stampsAreCloseTimes ? t - barMs : t,
        o: b.o,
        h: b.h,
        l: b.l,
        c: b.c,
        v: Number.isFinite(b.v) ? b.v : 0,
      });
    }
    // The API returns newest first.
    return bars.sort((a, b) => a.t - b.t);
  }

  /**
   * The API does not document whether a bar's timestamp is its open or its
   * close. Signals depend on getting this right, so it is measured: the
   * newest completed one-minute bar is at least a minute old if stamped with
   * its open, and less than a minute old if stamped with its close.
   */
  private detectStampConvention(rawNewest: number, now: number): void {
    if (this.stampsAreCloseTimes !== null) return;
    const age = now - rawNewest;
    if (age < 0 || age > 3 * 60_000) return; // stale or skewed: cannot tell
    this.stampsAreCloseTimes = age < 50_000;
    this.log.info(
      `Bar timestamps mark the bar ${this.stampsAreCloseTimes ? "close" : "open"} (newest completed bar is ${Math.round(age / 1000)}s old)`
    );
  }

  /**
   * Historical bars, by contract. The contract traded today barely traded
   * before it became the front month, so a window longer than a week brings
   * the earlier contracts as well, for history.ts to join at the rolls.
   */
  async history(
    symbol: string,
    tf: Timeframe,
    from: number,
    to: number,
    earlier = true
  ): Promise<Result<ContractBars[]>> {
    const spec = this.instruments.get(symbol);
    const id = spec ? dataContract(spec) : undefined;
    if (!id) return err(`No contract resolved for ${symbol}`);
    const current = await this.contractHistory(id, tf, from, to);
    if (!current.ok) return current;
    const contracts: ContractBars[] = [{ contractId: id, bars: current.value }];
    if (!earlier || to - from <= STITCH_ABOVE_MS) return ok(contracts);

    for (const older of previousContracts(id, EARLIER_CONTRACTS)) {
      const res = await this.contractHistory(older, tf, from, to);
      // A month the product is not listed in has no bars, and may be refused.
      if (res.ok && res.value.length > 0) contracts.push({ contractId: older, bars: res.value });
    }
    return ok(contracts);
  }

  async contractHistory(
    contractId: string,
    tf: Timeframe,
    from: number,
    to: number
  ): Promise<Result<Bar[]>> {
    const barMs = TIMEFRAME_MS[tf];
    const all = new Map<number, Bar>();
    let end = to;

    // Page backwards from `to` until `from` is covered.
    let slowedDown = 0;
    for (let page = 0; page < 12 && end > from; page++) {
      await this.pace();
      const res = await this.client.retrieveBars({
        contractId,
        live: false,
        startTime: new Date(from).toISOString(),
        endTime: new Date(end).toISOString(),
        unit: UNIT_MINUTE,
        unitNumber: TF_MINUTES[tf],
        limit: MAX_BARS,
        includePartialBar: false,
      });
      if (res.status === 429 && slowedDown < 5) {
        slowedDown++;
        page--;
        await this.sleep(RATE_LIMIT_PAUSE_MS * slowedDown);
        continue;
      }
      if (!res.success || !res.data) return err(res.error ?? "No response");
      if (!res.data.success) {
        return err(res.data.errorMessage ?? `Bars rejected (code ${res.data.errorCode})`);
      }

      const bars = this.parse(res.data.bars, barMs);
      if (bars.length === 0) break;
      for (const b of bars) all.set(b.t, b);

      const oldest = (bars[0] as Bar).t;
      if (bars.length < MAX_BARS || oldest <= from) break;
      end = oldest - 1;
    }
    return ok([...all.values()].sort((a, b) => a.t - b.t));
  }

  async start(handlers: FeedHandlers): Promise<Result<void>> {
    this.handlers = handlers;
    if (!(await this.client.ensureAuthenticated())) {
      this.detail = "Login failed";
      return err("Could not authenticate for market data");
    }

    for (const spec of this.instruments.values()) {
      const id = dataContract(spec);
      if (!id) {
        this.detail = `No contract resolved for ${spec.symbol}`;
        return err(this.detail);
      }
      const readers = this.contractSymbols.get(id) ?? [];
      if (!readers.includes(spec.symbol)) readers.push(spec.symbol);
      this.contractSymbols.set(id, readers);
    }

    this.running = true;
    this.connected = true;
    this.detail = "Polling one-minute bars";

    if (this.opts.streamQuotes !== false) await this.startStream();
    this.schedule();
    return ok(undefined);
  }

  private async startStream(): Promise<void> {
    this.client.setRealTimeEventHandlers({
      onQuote: (contractId: string, q: RealTimeQuote) => {
        const symbols = this.contractSymbols.get(contractId);
        if (!symbols) return;
        const price =
          q.lastPrice ??
          (q.bestBid !== undefined && q.bestAsk !== undefined
            ? (q.bestBid + q.bestAsk) / 2
            : undefined);
        if (price !== undefined && Number.isFinite(price) && price > 0) {
          for (const symbol of symbols) this.handlers?.onPrice(symbol, price, this.clock.now());
        }
      },
      onTrade: (contractId: string, data: unknown) => {
        const symbols = this.contractSymbols.get(contractId);
        if (!symbols || !this.flow) return;
        const trades = parseTrades(data, this.clock.now());
        if (!this.sawTrades) {
          // The message format is not documented; show the first one so it can be checked.
          this.sawTrades = true;
          this.log.info(`First trade message for ${symbols.join(", ")}: ${trades.length} trade(s) read`, {
            sample: JSON.stringify(data).slice(0, 300),
          });
        }
        this.flow.add(contractId, trades);
      },
      onDisconnected: () => {
        this.flow?.streamDown();
        this.streaming = false;
        this.log.warn("Quote stream disconnected; continuing on one-minute bars");
        this.retryStream();
      },
      onReconnected: () => {
        // Flow resumes with the first minute watched from its start.
        this.flow?.streamUp(this.clock.now());
        this.streaming = true;
        this.streamRetryMs = 0;
        this.log.info("Quote stream reconnected");
      },
    });

    try {
      this.streaming = await this.client.connectMarketHub({
        contractIds: [...this.contractSymbols.keys()],
        subscribeQuotes: true,
        subscribeTrades: this.flow !== null,
        subscribeDepth: false,
      });
      if (this.streaming) this.flow?.streamUp(this.clock.now());
    } catch (e) {
      this.streaming = false;
      this.log.warn("Quote stream unavailable; continuing on one-minute bars", {
        error: errorMessage(e),
      });
    }
    if (this.streaming) this.streamRetryMs = 0;
    else this.retryStream();
  }

  /**
   * Try the stream again later. SignalR stops trying after about half a
   * minute; without this a dropped stream would stay down until the engine
   * was restarted. A fresh connection also picks up a renewed session token.
   */
  private retryStream(): void {
    if (!this.running || this.streamRetry) return;
    const base = this.opts.streamRetryMs ?? STREAM_RETRY_MS;
    const wait = this.streamRetryMs === 0 ? base : Math.min(this.streamRetryMs * 2, STREAM_RETRY_MAX_MS);
    this.streamRetryMs = wait;
    this.log.info(`Quote stream: trying again in ${Math.max(1, Math.round(wait / 60_000))} minute(s)`);
    this.streamRetry = setTimeout(() => {
      this.streamRetry = null;
      void this.restartStream();
    }, wait);
  }

  private async restartStream(): Promise<void> {
    if (!this.running) return;
    try {
      await this.client.disconnectMarketHub();
    } catch {
      // it is already down
    }
    await this.startStream();
    if (this.streaming) this.log.info("Quote stream reconnected");
  }

  private schedule(): void {
    if (!this.running) return;
    const interval = this.opts.pollIntervalMs ?? 60_000;
    const offset = this.opts.pollOffsetMs ?? 4000;
    const now = Date.now();
    const next = Math.ceil((now - offset) / interval) * interval + offset;
    this.timer = setTimeout(
      () => {
        void this.poll().finally(() => this.schedule());
      },
      Math.max(next - now, 250)
    );
  }

  /** Fetch bars that closed since the last poll and hand them on in order. */
  async poll(): Promise<void> {
    if (this.polling || !this.handlers) return;
    this.polling = true;
    const now = this.clock.now();
    const barMs = TIMEFRAME_MS["1m"];

    try {
      let failures = 0;
      for (const [contractId, symbols] of this.contractSymbols) {
        const last = this.lastBar.get(contractId);
        const from = last !== undefined ? last + barMs : now - 5 * barMs;

        await this.pace();
        const res = await this.client.retrieveBars({
          contractId,
          live: false,
          startTime: new Date(from - barMs).toISOString(),
          endTime: new Date(now).toISOString(),
          unit: UNIT_MINUTE,
          unitNumber: 1,
          limit: 500,
          includePartialBar: false,
        });
        if (!res.success || !res.data?.success) {
          failures++;
          this.log.debug(`Bar poll failed for ${symbols.join(", ")}`, {
            error: res.error ?? res.data?.errorMessage,
          });
          continue;
        }

        const raw = res.data.bars ?? [];
        if (raw.length > 0 && isTradableTime(now, this.session)) {
          const newest = Math.max(...raw.map((b) => Date.parse(b.t)).filter(Number.isFinite));
          this.detectStampConvention(newest, now);
        }

        for (const bar of this.parse(raw, barMs)) {
          if (last !== undefined && bar.t <= last) continue;
          if (bar.t + barMs > now) continue; // not closed yet
          if ((this.lastBar.get(contractId) ?? -1) >= bar.t) continue;
          this.lastBar.set(contractId, bar.t);
          const flow = this.flow?.forBar(contractId, bar);
          if (flow) Object.assign(bar, flow);
          // Each reader gets its own copy: the engine builds on the bar it is handed.
          for (const symbol of symbols) await this.handlers.onBar(symbol, { ...bar });
        }
      }

      this.connected = failures < this.contractSymbols.size;
      const fl = this.flow?.status();
      const flowNote = fl && fl.bars > 0 ? `, order flow on ${Math.round((fl.withFlow / fl.bars) * 100)}% of bars` : "";
      this.detail = this.connected
        ? `Polling one-minute bars${this.streaming ? ` with live quotes${flowNote}` : ""}`
        : "Market data requests are failing";
    } catch (e) {
      this.connected = false;
      this.detail = `Market data error: ${errorMessage(e)}`;
      this.log.warn("Bar poll threw", { error: errorMessage(e) });
    } finally {
      this.polling = false;
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.streamRetry) clearTimeout(this.streamRetry);
    this.streamRetry = null;
    try {
      await this.client.disconnectMarketHub();
    } catch {
      // already gone
    }
    this.connected = false;
    this.streaming = false;
    this.detail = "Stopped";
  }

  status(): FeedStatus {
    const lastBarAt: Record<string, number> = {};
    for (const [contractId, symbols] of this.contractSymbols) {
      const t = this.lastBar.get(contractId);
      if (t !== undefined) for (const symbol of symbols) lastBarAt[symbol] = t;
    }
    return {
      kind: "projectx",
      connected: this.connected,
      detail: this.detail,
      simulated: false,
      lastBarAt,
      streaming: this.streaming,
    };
  }
}

// ---------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------

export interface ReplayOptions {
  /** Real milliseconds to wait between bars; 0 runs as fast as possible */
  delayMs?: number;
  /** Bars at or before this time are history only and are not replayed */
  startAt?: number;
  label?: string;
}

/**
 * Replays stored one-minute bars through the engine, driving a simulated
 * clock. Used for tests and for demonstrations on synthetic data.
 */
export class ReplayFeed implements MarketFeed {
  private running = false;
  private done = false;
  private lastBar = new Map<string, number>();
  private loop: Promise<void> | null = null;

  constructor(
    private bars: Map<string, Bar[]>,
    private clock: SimClock,
    private opts: ReplayOptions = {}
  ) {}

  /** A replay has one series per symbol, which stands as its own contract. */
  async history(symbol: string, tf: Timeframe, from: number, to: number): Promise<Result<ContractBars[]>> {
    const bars = await this.contractHistory(symbol, tf, from, to);
    return bars.ok ? ok([{ contractId: symbol, bars: bars.value }]) : bars;
  }

  async contractHistory(contractId: string, tf: Timeframe, from: number, to: number): Promise<Result<Bar[]>> {
    const source = this.bars.get(contractId);
    if (!source) return err(`No data for ${contractId}`);
    const limit = Math.min(to, this.opts.startAt ?? to);
    const slice = source.filter((b) => b.t >= from && b.t + TIMEFRAME_MS["1m"] <= limit);
    return ok(tf === "1m" ? slice : resample(slice, tf));
  }

  /** Every bar across all symbols, in the order the market produced them. */
  private timeline(): { symbol: string; bar: Bar }[] {
    const startAt = this.opts.startAt ?? -Infinity;
    const all: { symbol: string; bar: Bar }[] = [];
    for (const [symbol, bars] of this.bars) {
      for (const bar of bars) {
        if (bar.t + TIMEFRAME_MS["1m"] > startAt) all.push({ symbol, bar });
      }
    }
    return all.sort((a, b) => a.bar.t - b.bar.t || a.symbol.localeCompare(b.symbol));
  }

  async start(handlers: FeedHandlers): Promise<Result<void>> {
    this.running = true;
    this.loop = this.run(handlers);
    return ok(undefined);
  }

  private async run(handlers: FeedHandlers): Promise<void> {
    const delay = this.opts.delayMs ?? 0;
    for (const { symbol, bar } of this.timeline()) {
      if (!this.running) return;
      // No separate price event: a replay only knows each bar's range, and a
      // jump straight to the close would fill stops at the close instead of
      // at the stop. The bar itself resolves exits.
      this.clock.set(bar.t + TIMEFRAME_MS["1m"]);
      await handlers.onBar(symbol, bar);
      this.lastBar.set(symbol, bar.t);
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    }
    this.done = true;
  }

  /** Resolves when the replay has played every bar. */
  async finished(): Promise<void> {
    await this.loop;
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  status(): FeedStatus {
    return {
      kind: "replay",
      connected: this.running && !this.done,
      detail: this.done
        ? "Replay finished"
        : `${this.opts.label ?? "Replaying stored bars"}`,
      simulated: true,
      lastBarAt: Object.fromEntries(this.lastBar),
      streaming: false,
    };
  }
}
