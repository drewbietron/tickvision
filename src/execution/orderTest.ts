/**
 * A controlled round trip through the live broker code on one account.
 *
 * Enter one contract at market with a stop and a target, read the
 * protection back from the broker, move the stop, close, and check that
 * nothing is left behind. Each step is reported as it happens, and the
 * whole record is returned for the file.
 *
 * This is the first thing the live code is ever run against a real account
 * for, so it insists on a Practice account unless told otherwise, and it
 * refuses to start unless the account is flat, the market is open and the
 * session has time left in it. Whatever happens, it leaves the account flat
 * or says loudly that it could not.
 */

import type { Order, Trade } from "../clients/projectx";
import type { Clock } from "../core/clock";
import { roundToTick } from "../core/instruments";
import { isTradableTime, minutesToHardClose, type SessionRules } from "../core/time";
import { err, ok, type InstrumentSpec, type Result, type Side } from "../core/types";
import { detectAccount } from "../topstep/rules";
import type { ProjectXBroker, ProjectXLike } from "./projectxBroker";

const TYPE_LIMIT = 1;
const TYPE_STOP = 4;
const TYPE_TRAILING_STOP = 5;
const SIDE_BUY = 0;
const SIDE_SELL = 1;

export interface OrderTestOptions {
  accountId: string;
  symbol: string;
  side: Side;
  /** A Practice account is required unless this is set */
  allowNonPractice?: boolean;
  /** How much of the session must be left, so the test cannot run into the close */
  minutesNeeded?: number;
}

export interface OrderTestDeps {
  client: ProjectXLike;
  broker: ProjectXBroker;
  instruments: Map<string, InstrumentSpec>;
  clock: Clock;
  session: SessionRules;
  /** The last traded price of a contract, from the gateway */
  lastPrice: (contractId: string) => Promise<Result<number>>;
  /** The id of the account a running engine is sending live orders to, if any */
  engineLiveOn?: () => Promise<string | null>;
  onStep?: (step: OrderTestStep) => void;
}

export interface OrderTestStep {
  name: string;
  ok: boolean;
  detail: string;
}

export interface OrderTestFill {
  t: string;
  side: "buy" | "sell";
  size: number;
  price: number;
  fees: number;
  pnl: number | null;
}

export interface OrderTestReport {
  ok: boolean;
  startedAt: number;
  finishedAt: number;
  account: { id: string; name: string; balanceBefore: number | null; balanceAfter: number | null };
  symbol: string;
  side: Side;
  contractId: string | null;
  /** Whether the broker attached the stop and target to the entry (Auto OCO Brackets) */
  nativeBrackets: boolean | null;
  entry: { refPrice: number; fillPrice: number; slippageTicks: number } | null;
  stop: { placed: number; movedTo: number | null; readBack: number | null } | null;
  target: number | null;
  exit: { price: number; reason: string; pnl: number; fees: number } | null;
  fills: OrderTestFill[];
  /** What was still on the account when the test finished, after any cleanup */
  leftovers: { positions: number; orders: number };
  steps: OrderTestStep[];
}

const fmt = (x: number): string => (Number.isInteger(x) ? String(x) : x.toFixed(2));

export async function runOrderTest(deps: OrderTestDeps, opts: OrderTestOptions): Promise<OrderTestReport> {
  const { broker, client, clock, session } = deps;
  const report: OrderTestReport = {
    ok: false,
    startedAt: clock.now(),
    finishedAt: 0,
    account: { id: opts.accountId, name: "", balanceBefore: null, balanceAfter: null },
    symbol: opts.symbol,
    side: opts.side,
    contractId: null,
    nativeBrackets: null,
    entry: null,
    stop: null,
    target: null,
    exit: null,
    fills: [],
    leftovers: { positions: 0, orders: 0 },
    steps: [],
  };
  const step = (name: string, isOk: boolean, detail: string): boolean => {
    const s = { name, ok: isOk, detail };
    report.steps.push(s);
    deps.onStep?.(s);
    return isOk;
  };
  const finish = (): OrderTestReport => {
    report.finishedAt = clock.now();
    report.ok = report.steps.every((s) => s.ok);
    return report;
  };

  const spec = deps.instruments.get(opts.symbol);
  if (!spec) {
    step("Instrument", false, `${opts.symbol} is not an instrument the engine knows`);
    return finish();
  }
  const id = Number(opts.accountId);

  // -- before anything is sent ----------------------------------------------

  const now = clock.now();
  const left = minutesToHardClose(now, session);
  const needed = opts.minutesNeeded ?? 20;
  if (!isTradableTime(now, session)) {
    step("Market open", false, "The market is closed, or it is a holiday");
    return finish();
  }
  if (left < needed) {
    step("Market open", false, `Only ${left} minutes left before the hard close; ${needed} are needed`);
    return finish();
  }
  step("Market open", true, `${left} minutes until the hard close`);

  if (deps.engineLiveOn) {
    const liveOn = await deps.engineLiveOn();
    if (liveOn === opts.accountId) {
      step("Engine", false, "The engine is sending live orders to this account. Stop it first.");
      return finish();
    }
    step("Engine", true, liveOn ? `The engine trades account ${liveOn} live, not this one` : "No engine is trading live");
  }

  const conn = await broker.connect();
  if (!conn.ok) {
    step("Account", false, conn.error);
    return finish();
  }
  if (conn.value.id !== opts.accountId) {
    // Cannot happen with an account id given, but the test never sends an
    // order to an account it did not name.
    step("Account", false, `Connected to ${conn.value.id}, not ${opts.accountId}`);
    return finish();
  }
  report.account.name = conn.value.name;
  report.account.balanceBefore = conn.value.balance;
  const kind = detectAccount(conn.value.name);
  if (kind.type !== "practice" && !opts.allowNonPractice) {
    step(
      "Account",
      false,
      `${conn.value.name} is not a Practice account. Activate one in TopstepX, or pass --allow-non-practice to test on this one.`
    );
    return finish();
  }
  step(
    "Account",
    true,
    `${conn.value.name} (${kind.type ?? "unknown kind"}), balance $${fmt(conn.value.balance)}` +
      (kind.type === "practice" ? "" : ". Not a Practice account, as allowed")
  );

  const contractId = spec.contractId;
  if (!contractId) {
    step("Contract", false, `No contract resolved for ${opts.symbol}`);
    return finish();
  }
  report.contractId = contractId;
  step("Contract", true, `${opts.symbol} is ${contractId}, tick ${spec.tickSize} worth $${spec.tickValue}`);

  const positions = await broker.positions();
  if (!positions.ok) {
    step("Account is flat", false, positions.error);
    return finish();
  }
  const orders = await openOrders(client, id);
  if (!orders.ok) {
    step("Account is flat", false, orders.error);
    return finish();
  }
  if (positions.value.length > 0 || orders.value.length > 0) {
    step(
      "Account is flat",
      false,
      `${positions.value.length} position(s) and ${orders.value.length} working order(s) are on the account. ` +
        "The test only runs on a flat account; close them in TopstepX first."
    );
    return finish();
  }
  step("Account is flat", true, "No positions, no working orders");

  const price = await deps.lastPrice(contractId);
  if (!price.ok) {
    step("Price", false, price.error);
    return finish();
  }
  step("Price", true, `Last ${fmt(price.value)}`);

  // -- the round trip ---------------------------------------------------------

  const dir = opts.side === "long" ? 1 : -1;
  const stopTicks = 2 * spec.minStopTicks;
  const targetTicks = 4 * spec.minStopTicks;
  const refPrice = price.value;
  const stopPrice = roundToTick(refPrice - dir * stopTicks * spec.tickSize, spec.tickSize);
  const targetPrice = roundToTick(refPrice + dir * targetTicks * spec.tickSize, spec.tickSize);
  const tag = `ordertest-${now}`;

  // Everything from the entry to the close. Returns false as soon as a step
  // fails, and the cleanup below runs whatever it returns.
  const roundTrip = async (): Promise<boolean> => {
    const entry = await broker.enter({
      symbol: opts.symbol,
      side: opts.side,
      qty: 1,
      refPrice,
      stopPrice,
      targetPrice,
      tag,
    });
    if (!entry.ok) return step("Entry", false, entry.error);
    const slippageTicks = Math.round(((entry.value.price - refPrice) * dir) / spec.tickSize);
    report.entry = { refPrice, fillPrice: entry.value.price, slippageTicks };
    report.nativeBrackets = Boolean(entry.value.refs.nativeBrackets);
    report.stop = { placed: entry.value.stopPrice, movedTo: null, readBack: null };
    report.target = entry.value.targetPrice;
    step(
      "Entry",
      true,
      `1 ${opts.symbol} ${opts.side} filled at ${fmt(entry.value.price)}, ${slippageTicks} tick(s) from the last price`
    );
    step(
      "Brackets",
      true,
      report.nativeBrackets
        ? "Attached to the entry by the broker (Auto OCO Brackets is on)"
        : "Placed as separate orders: enable Auto OCO Brackets in TopstepX settings"
    );

    // What rests at the broker, read straight from the account.
    const resting = await openOrders(client, id, contractId);
    const exitSide = opts.side === "long" ? SIDE_SELL : SIDE_BUY;
    const stop = resting.ok ? resting.value.find((o) => isStop(o) && o.side === exitSide) : undefined;
    const target = resting.ok
      ? resting.value.find((o) => o.type === TYPE_LIMIT && o.side === exitSide)
      : undefined;
    const protective =
      stop?.stopPrice != null &&
      (opts.side === "long" ? stop.stopPrice < entry.value.price : stop.stopPrice > entry.value.price);
    step(
      "Protection resting",
      protective,
      !resting.ok
        ? resting.error
        : `${stop ? `stop at ${fmt(stop.stopPrice as number)}` : "NO STOP"}, ${
            target ? `target at ${fmt(target.limitPrice as number)}` : "no target"
          }`
    );
    if (!protective) return false;

    // The broker may have taken the position out already, if the market ran.
    const early = await broker.pollExits();
    const gone = early.find((e) => e.symbol === opts.symbol);
    if (gone) {
      report.exit = { price: gone.price, reason: gone.reason, pnl: gone.pnl, fees: gone.fees };
      return step("Stop move", true, `Skipped: the position was closed by its ${gone.reason} at ${fmt(gone.price)}`);
    }

    const movedTo = roundToTick(entry.value.stopPrice + dir * 10 * spec.tickSize, spec.tickSize);
    const moved = await broker.moveStop(opts.symbol, movedTo);
    const after = await openOrders(client, id, contractId);
    const readBack = after.ok ? (after.value.find((o) => isStop(o))?.stopPrice ?? null) : null;
    report.stop = { ...(report.stop as NonNullable<OrderTestReport["stop"]>), movedTo, readBack };
    const stopMoved = step(
      "Stop move",
      moved.ok && readBack === movedTo,
      !moved.ok
        ? moved.error
        : readBack === movedTo
          ? `Moved to ${fmt(movedTo)} and read back at ${fmt(movedTo)}`
          : `Asked for ${fmt(movedTo)}, the account shows ${readBack === null ? "no stop" : fmt(readBack)}`
    );

    const closed = await broker.close(opts.symbol, "manual");
    if (!closed.ok) return step("Close", false, closed.error);
    report.exit = {
      price: closed.value.price,
      reason: closed.value.reason,
      pnl: closed.value.pnl,
      fees: closed.value.fees,
    };
    step(
      "Close",
      true,
      `Closed at ${fmt(closed.value.price)}: P&L $${closed.value.pnl.toFixed(2)} after $${closed.value.fees.toFixed(2)} in fees`
    );
    return stopMoved;
  };

  try {
    await roundTrip();
  } finally {
    // Whatever happened above, the account must be left as it was found.
    const left = await ensureFlat(client, broker, id, contractId);
    report.leftovers = left;
    const flat = left.positions === 0 && left.orders === 0;
    step(
      "Flat afterwards",
      flat,
      flat
        ? "No position, no working orders"
        : left.positions < 0 || left.orders < 0
          ? "Could not read the account back. Check TopstepX by hand now."
          : `STILL ON THE ACCOUNT: ${left.positions} position(s), ${left.orders} order(s). Close them by hand in TopstepX now.`
    );
  }
  // With nothing filled there are no fills to look for.
  if (!report.entry) return finish();

  // -- the record ---------------------------------------------------------------

  const since = new Date(report.startedAt - 60_000).toISOString();
  const trades = await client.searchTrades(since, undefined, id);
  if (trades.success && trades.data?.success) {
    report.fills = trades.data.trades
      .filter((f: Trade) => f.contractId === contractId && !f.voided)
      .map((f: Trade) => ({
        t: f.creationTimestamp,
        side: f.side === SIDE_BUY ? ("buy" as const) : ("sell" as const),
        size: f.size,
        price: f.price,
        fees: f.fees,
        pnl: f.profitAndLoss,
      }));
    const fees = report.fills.reduce((a, f) => a + f.fees, 0);
    step(
      "Fills on record",
      report.fills.length >= 2,
      `${report.fills.length} fill(s), $${fees.toFixed(2)} in fees` +
        (report.fills.length < 2 ? ". Expected the entry and the exit" : "")
    );
  } else {
    step("Fills on record", false, trades.error ?? trades.data?.errorMessage ?? "Trade search failed");
  }

  const acct = await broker.account();
  if (acct.ok) {
    report.account.balanceAfter = acct.value.balance;
    const before = report.account.balanceBefore ?? acct.value.balance;
    step("Balance", true, `$${fmt(before)} before, $${fmt(acct.value.balance)} after`);
  } else {
    step("Balance", false, acct.error);
  }

  return finish();
}

const isStop = (o: Order): boolean => o.type === TYPE_STOP || o.type === TYPE_TRAILING_STOP;

async function openOrders(client: ProjectXLike, accountId: number, contractId?: string): Promise<Result<Order[]>> {
  const res = await client.searchOpenOrders(accountId);
  if (!res.success || !res.data) return err(res.error ?? "Open order search: no response");
  if (!res.data.success) return err(res.data.errorMessage ?? "Open order search was rejected");
  return ok(res.data.orders.filter((o) => contractId === undefined || o.contractId === contractId));
}

/**
 * Cancel and close whatever the test left on the contract, and report what
 * remains. Anything left is for the user to remove by hand, at once.
 */
async function ensureFlat(
  client: ProjectXLike,
  broker: ProjectXBroker,
  accountId: number,
  contractId: string
): Promise<{ positions: number; orders: number }> {
  const count = async () => {
    const pos = await broker.positions();
    const ord = await openOrders(client, accountId, contractId);
    return {
      positions: pos.ok ? pos.value.filter((p) => p.contractId === contractId).length : -1,
      orders: ord.ok ? ord.value.length : -1,
      orderIds: ord.ok ? ord.value.map((o) => o.id) : [],
    };
  };
  let state = await count();
  if (state.positions === 0 && state.orders === 0) return { positions: 0, orders: 0 };

  // Not knowing is treated as not flat: closing an already flat contract
  // costs nothing, leaving a position behind could cost a great deal.
  for (const orderId of state.orderIds) await client.cancelOrder(orderId, accountId);
  if (state.positions !== 0) await client.closePosition(contractId, accountId);
  state = await count();
  // A cancelled bracket leg can appear a moment later; look once more.
  for (const orderId of state.orderIds) await client.cancelOrder(orderId, accountId);
  state = await count();
  return { positions: state.positions, orders: state.orders };
}
