/**
 * The markets the system trades, and the contract sizes each trades in.
 *
 * A market is named by its full-size contract: the Nasdaq-100 is "NQ". It
 * has one record of prices, one set of tests and one place on the
 * dashboard. Where the exchange also lists a micro (MNQ), that is a
 * smaller size of the same market, a tenth of it unless noted, and matters
 * only when an order is sized: a trade goes in whole contracts when the
 * risk budget buys one, and in micros when it does not. Bitcoin and Ether
 * are the exceptions in name only. Topstep does not offer their full-size
 * contracts, so "BTC" and "ETH" trade in their micros alone.
 *
 * Fees are TopstepX all-in round-turn costs (commission + exchange + NFA) as
 * published at help.topstep.com "TopstepX Commissions and Fees", read
 * 2026-10-02. Tick size and tick value are overridden at runtime by whatever
 * the broker reports.
 *
 * Every market the Topstep gateway offers is here (its available contracts,
 * read 2026-10-02): 36 of them. The grains and livestock keep shorter hours
 * than the rest, a day session that ends early in the afternoon, and carry
 * those hours with them so nothing is opened or held outside them. The
 * gateway's other contracts are further sizes of markets already listed
 * (E-mini crude, natural gas and euro), left out because the micro and the
 * full size already cover them.
 *
 * A size may tick more coarsely than its market: Micro EUR/USD and Micro
 * AUD/USD move in steps of 0.0001 where the full-size contracts move in
 * 0.00005. Prices set on the coarser grid are valid in both.
 */

import type { MarketHours } from "./time";
import type { AssetGroup, InstrumentSpec } from "./types";

/** One contract size of a market */
export interface ContractSize {
  /** Exchange root, e.g. "MNQ" */
  root: string;
  name: string;
  /** Dollar value of one tick for one contract */
  tickValue: number;
  /** All-in round-turn cost per contract, USD */
  feeRoundTurn: number;
  /** What one contract counts for against Topstep's position limits, which are stated in minis */
  miniEquivalent: number;
  /** Its own tick, where it is coarser than the market's */
  tickSize?: number;
}

export interface MarketDef {
  /** The market, named by its full-size contract */
  symbol: string;
  name: string;
  tickSize: number;
  group: AssetGroup;
  /** Smallest stop distance (ticks) the system will accept, to stay clear of "tight bracket" scalping */
  minStopTicks: number;
  /** The sizes Topstep allows, largest first */
  sizes: ContractSize[];
  /** Its own hours, where it does not trade around the clock */
  hours?: MarketHours;
}

/** Grains trade by day from 08:30 to 13:20 CT. Positions are out five minutes before. */
const GRAIN_HOURS: MarketHours = { openMin: 8 * 60 + 30, hardCloseMin: 13 * 60 + 15 };
/** Livestock trades from 08:30 to 13:05 CT only. */
const LIVESTOCK_HOURS: MarketHours = { openMin: 8 * 60 + 30, hardCloseMin: 13 * 60 };

export const MARKETS: Record<string, MarketDef> = {
  NQ: {
    symbol: "NQ",
    name: "Nasdaq-100",
    tickSize: 0.25,
    group: "equity_index",
    minStopTicks: 40,
    sizes: [
      { root: "NQ", name: "E-mini Nasdaq-100", tickValue: 5, feeRoundTurn: 3.78, miniEquivalent: 1 },
      { root: "MNQ", name: "Micro E-mini Nasdaq-100", tickValue: 0.5, feeRoundTurn: 1.22, miniEquivalent: 0.1 },
    ],
  },
  ES: {
    symbol: "ES",
    name: "S&P 500",
    tickSize: 0.25,
    group: "equity_index",
    minStopTicks: 12,
    sizes: [
      { root: "ES", name: "E-mini S&P 500", tickValue: 12.5, feeRoundTurn: 3.78, miniEquivalent: 1 },
      { root: "MES", name: "Micro E-mini S&P 500", tickValue: 1.25, feeRoundTurn: 1.22, miniEquivalent: 0.1 },
    ],
  },
  YM: {
    symbol: "YM",
    name: "Dow",
    tickSize: 1,
    group: "equity_index",
    minStopTicks: 25,
    sizes: [
      { root: "YM", name: "E-mini Dow", tickValue: 5, feeRoundTurn: 3.78, miniEquivalent: 1 },
      { root: "MYM", name: "Micro E-mini Dow", tickValue: 0.5, feeRoundTurn: 1.22, miniEquivalent: 0.1 },
    ],
  },
  RTY: {
    symbol: "RTY",
    name: "Russell 2000",
    tickSize: 0.1,
    group: "equity_index",
    minStopTicks: 20,
    sizes: [
      { root: "RTY", name: "E-mini Russell 2000", tickValue: 5, feeRoundTurn: 3.78, miniEquivalent: 1 },
      { root: "M2K", name: "Micro E-mini Russell 2000", tickValue: 0.5, feeRoundTurn: 1.22, miniEquivalent: 0.1 },
    ],
  },
  NKD: {
    symbol: "NKD",
    name: "Nikkei 225",
    tickSize: 5,
    group: "equity_index",
    minStopTicks: 6,
    sizes: [
      { root: "NKD", name: "Nikkei 225 (dollar)", tickValue: 25, feeRoundTurn: 5.32, miniEquivalent: 1 },
    ],
  },
  CL: {
    symbol: "CL",
    name: "WTI Crude Oil",
    tickSize: 0.01,
    group: "energy",
    minStopTicks: 12,
    sizes: [
      { root: "CL", name: "WTI Crude Oil", tickValue: 10, feeRoundTurn: 4.02, miniEquivalent: 1 },
      // Includes the $0.10 per side exchange fee rise of 1 October 2026
      { root: "MCL", name: "Micro WTI Crude Oil", tickValue: 1, feeRoundTurn: 1.72, miniEquivalent: 0.1 },
    ],
  },
  NG: {
    symbol: "NG",
    name: "Natural Gas",
    tickSize: 0.001,
    group: "energy",
    minStopTicks: 12,
    sizes: [
      { root: "NG", name: "Henry Hub Natural Gas", tickValue: 10, feeRoundTurn: 4.22, miniEquivalent: 1 },
      // Includes the $0.10 per side exchange fee rise of 1 October 2026
      { root: "MNG", name: "Micro Henry Hub Natural Gas", tickValue: 1, feeRoundTurn: 1.92, miniEquivalent: 0.1 },
    ],
  },
  HO: {
    symbol: "HO",
    name: "Heating Oil",
    tickSize: 0.0001,
    group: "energy",
    minStopTicks: 30,
    sizes: [
      { root: "HO", name: "NY Harbor ULSD (heating oil)", tickValue: 4.2, feeRoundTurn: 4.02, miniEquivalent: 1 },
    ],
  },
  RB: {
    symbol: "RB",
    name: "Gasoline",
    tickSize: 0.0001,
    group: "energy",
    minStopTicks: 30,
    sizes: [
      { root: "RB", name: "RBOB Gasoline", tickValue: 4.2, feeRoundTurn: 4.02, miniEquivalent: 1 },
    ],
  },
  GC: {
    symbol: "GC",
    name: "Gold",
    tickSize: 0.1,
    group: "metals",
    minStopTicks: 20,
    sizes: [
      { root: "GC", name: "Gold", tickValue: 10, feeRoundTurn: 4.32, miniEquivalent: 1 },
      { root: "MGC", name: "Micro Gold", tickValue: 1, feeRoundTurn: 1.92, miniEquivalent: 0.1 },
    ],
  },
  SI: {
    symbol: "SI",
    name: "Silver",
    tickSize: 0.005,
    group: "metals",
    minStopTicks: 6,
    sizes: [
      { root: "SI", name: "Silver", tickValue: 25, feeRoundTurn: 4.32, miniEquivalent: 1 },
      // 1,000 ounces against the 5,000-ounce contract: a fifth, not a tenth
      { root: "SIL", name: "Micro Silver", tickValue: 5, feeRoundTurn: 2.72, miniEquivalent: 0.2 },
    ],
  },
  HG: {
    symbol: "HG",
    name: "Copper",
    tickSize: 0.0005,
    group: "metals",
    minStopTicks: 10,
    sizes: [
      { root: "HG", name: "Copper", tickValue: 12.5, feeRoundTurn: 4.32, miniEquivalent: 1 },
      { root: "MHG", name: "Micro Copper", tickValue: 1.25, feeRoundTurn: 1.92, miniEquivalent: 0.1 },
    ],
  },
  PL: {
    symbol: "PL",
    name: "Platinum",
    tickSize: 0.1,
    group: "metals",
    minStopTicks: 25,
    sizes: [
      { root: "PL", name: "Platinum", tickValue: 5, feeRoundTurn: 4.32, miniEquivalent: 1 },
    ],
  },
  BTC: {
    symbol: "BTC",
    name: "Bitcoin",
    tickSize: 5,
    group: "crypto",
    minStopTicks: 60,
    sizes: [
      // A tenth of a bitcoin, quoted in dollars per bitcoin in steps of $5. Topstep caps it "at mini-equivalent lot sizes, not standard micro scaling": where five minis are allowed, five of these are.
      { root: "MBT", name: "Micro Bitcoin", tickValue: 0.5, feeRoundTurn: 2.82, miniEquivalent: 1 },
    ],
  },
  ETH: {
    symbol: "ETH",
    name: "Ether",
    tickSize: 0.5,
    group: "crypto",
    minStopTicks: 200,
    sizes: [
      // A tenth of an ether, quoted in dollars per ether in steps of $0.50. Counted like Micro Bitcoin.
      { root: "MET", name: "Micro Ether", tickValue: 0.05, feeRoundTurn: 0.72, miniEquivalent: 1 },
    ],
  },
  ZN: {
    symbol: "ZN",
    name: "10-Year Treasury Note",
    tickSize: 0.015625,
    group: "rates",
    minStopTicks: 8,
    sizes: [
      { root: "ZN", name: "10-Year T-Note", tickValue: 15.625, feeRoundTurn: 2.62, miniEquivalent: 1 },
    ],
  },
  ZB: {
    symbol: "ZB",
    name: "30-Year Treasury Bond",
    tickSize: 0.03125,
    group: "rates",
    minStopTicks: 4,
    sizes: [
      { root: "ZB", name: "30-Year T-Bond", tickValue: 31.25, feeRoundTurn: 2.76, miniEquivalent: 1 },
    ],
  },
  ZF: {
    symbol: "ZF",
    name: "5-Year Treasury Note",
    tickSize: 0.0078125,
    group: "rates",
    minStopTicks: 16,
    sizes: [
      { root: "ZF", name: "5-Year T-Note", tickValue: 7.8125, feeRoundTurn: 2.32, miniEquivalent: 1 },
    ],
  },
  ZT: {
    symbol: "ZT",
    name: "2-Year Treasury Note",
    tickSize: 0.00390625,
    group: "rates",
    minStopTicks: 16,
    sizes: [
      { root: "ZT", name: "2-Year T-Note", tickValue: 7.8125, feeRoundTurn: 2.32, miniEquivalent: 1 },
    ],
  },
  UB: {
    symbol: "UB",
    name: "Ultra Treasury Bond",
    tickSize: 0.03125,
    group: "rates",
    minStopTicks: 4,
    sizes: [
      { root: "UB", name: "Ultra T-Bond", tickValue: 31.25, feeRoundTurn: 2.92, miniEquivalent: 1 },
    ],
  },
  TN: {
    symbol: "TN",
    name: "Ultra 10-Year Treasury Note",
    tickSize: 0.015625,
    group: "rates",
    minStopTicks: 8,
    sizes: [
      { root: "TN", name: "Ultra 10-Year T-Note", tickValue: 15.625, feeRoundTurn: 2.62, miniEquivalent: 1 },
    ],
  },
  "6E": {
    symbol: "6E",
    name: "Euro",
    tickSize: 0.00005,
    group: "fx",
    minStopTicks: 20,
    sizes: [
      { root: "6E", name: "Euro FX", tickValue: 6.25, feeRoundTurn: 4.22, miniEquivalent: 1 },
      // Ticks at 0.0001, twice the full-size contract's step
      { root: "M6E", name: "Micro EUR/USD", tickValue: 1.25, feeRoundTurn: 1, miniEquivalent: 0.1, tickSize: 0.0001 },
    ],
  },
  "6B": {
    symbol: "6B",
    name: "British Pound",
    tickSize: 0.0001,
    group: "fx",
    minStopTicks: 20,
    sizes: [
      { root: "6B", name: "British Pound", tickValue: 6.25, feeRoundTurn: 4.22, miniEquivalent: 1 },
      { root: "M6B", name: "Micro GBP/USD", tickValue: 0.625, feeRoundTurn: 1, miniEquivalent: 0.1 },
    ],
  },
  "6A": {
    symbol: "6A",
    name: "Australian Dollar",
    tickSize: 0.00005,
    group: "fx",
    minStopTicks: 25,
    sizes: [
      { root: "6A", name: "Australian Dollar", tickValue: 5, feeRoundTurn: 4.22, miniEquivalent: 1 },
      // Ticks at 0.0001, twice the full-size contract's step
      { root: "M6A", name: "Micro AUD/USD", tickValue: 1, feeRoundTurn: 1, miniEquivalent: 0.1, tickSize: 0.0001 },
    ],
  },
  "6J": {
    symbol: "6J",
    name: "Japanese Yen",
    tickSize: 0.0000005,
    group: "fx",
    minStopTicks: 20,
    sizes: [
      { root: "6J", name: "Japanese Yen", tickValue: 6.25, feeRoundTurn: 4.22, miniEquivalent: 1 },
    ],
  },
  "6C": {
    symbol: "6C",
    name: "Canadian Dollar",
    tickSize: 0.00005,
    group: "fx",
    minStopTicks: 25,
    sizes: [
      { root: "6C", name: "Canadian Dollar", tickValue: 5, feeRoundTurn: 4.22, miniEquivalent: 1 },
    ],
  },
  "6S": {
    symbol: "6S",
    name: "Swiss Franc",
    tickSize: 0.00005,
    group: "fx",
    minStopTicks: 20,
    sizes: [
      { root: "6S", name: "Swiss Franc", tickValue: 6.25, feeRoundTurn: 4.22, miniEquivalent: 1 },
    ],
  },
  "6M": {
    symbol: "6M",
    name: "Mexican Peso",
    tickSize: 0.00001,
    group: "fx",
    minStopTicks: 25,
    sizes: [
      { root: "6M", name: "Mexican Peso", tickValue: 5, feeRoundTurn: 4.22, miniEquivalent: 1 },
    ],
  },
  "6N": {
    symbol: "6N",
    name: "New Zealand Dollar",
    tickSize: 0.00005,
    group: "fx",
    minStopTicks: 25,
    sizes: [
      { root: "6N", name: "New Zealand Dollar", tickValue: 5, feeRoundTurn: 4.22, miniEquivalent: 1 },
    ],
  },
  // ---- Grains and livestock: day session only (see `hours`) ----------------
  ZC: {
    symbol: "ZC",
    name: "Corn",
    tickSize: 0.25,
    group: "agriculture",
    minStopTicks: 10,
    hours: GRAIN_HOURS,
    sizes: [{ root: "ZC", name: "Corn", tickValue: 12.5, feeRoundTurn: 5.28, miniEquivalent: 1 }],
  },
  ZW: {
    symbol: "ZW",
    name: "Wheat",
    tickSize: 0.25,
    group: "agriculture",
    minStopTicks: 10,
    hours: GRAIN_HOURS,
    sizes: [{ root: "ZW", name: "Chicago SRW Wheat", tickValue: 12.5, feeRoundTurn: 5.28, miniEquivalent: 1 }],
  },
  ZS: {
    symbol: "ZS",
    name: "Soybeans",
    tickSize: 0.25,
    group: "agriculture",
    minStopTicks: 10,
    hours: GRAIN_HOURS,
    sizes: [{ root: "ZS", name: "Soybeans", tickValue: 12.5, feeRoundTurn: 5.28, miniEquivalent: 1 }],
  },
  ZM: {
    symbol: "ZM",
    name: "Soybean Meal",
    tickSize: 0.1,
    group: "agriculture",
    minStopTicks: 12,
    hours: GRAIN_HOURS,
    sizes: [{ root: "ZM", name: "Soybean Meal", tickValue: 10, feeRoundTurn: 5.28, miniEquivalent: 1 }],
  },
  ZL: {
    symbol: "ZL",
    name: "Soybean Oil",
    tickSize: 0.01,
    group: "agriculture",
    minStopTicks: 20,
    hours: GRAIN_HOURS,
    sizes: [{ root: "ZL", name: "Soybean Oil", tickValue: 6, feeRoundTurn: 5.28, miniEquivalent: 1 }],
  },
  LE: {
    symbol: "LE",
    name: "Live Cattle",
    tickSize: 0.025,
    group: "agriculture",
    minStopTicks: 12,
    hours: LIVESTOCK_HOURS,
    sizes: [{ root: "LE", name: "Live Cattle", tickValue: 10, feeRoundTurn: 5.22, miniEquivalent: 1 }],
  },
  HE: {
    symbol: "HE",
    name: "Lean Hogs",
    tickSize: 0.025,
    group: "agriculture",
    minStopTicks: 12,
    hours: LIVESTOCK_HOURS,
    sizes: [{ root: "HE", name: "Lean Hogs", tickValue: 10, feeRoundTurn: 5.22, miniEquivalent: 1 }],
  },
};

function specOf(market: MarketDef, size: ContractSize): InstrumentSpec {
  const tickSize = size.tickSize ?? market.tickSize;
  return {
    symbol: market.symbol,
    root: size.root,
    name: market.name,
    contractName: size.name,
    tickSize,
    tickValue: size.tickValue,
    feeRoundTurn: size.feeRoundTurn,
    miniEquivalent: size.miniEquivalent,
    group: market.group,
    // The same distance in price, counted in this size's ticks
    minStopTicks: Math.ceil((market.minStopTicks * market.tickSize) / tickSize - 1e-9),
    ...(market.hours ? { hours: market.hours } : {}),
  };
}

/** Every contract size of every market, by exchange root ("MNQ", "NQ", "MBT"). */
export const INSTRUMENTS: Record<string, InstrumentSpec> = Object.fromEntries(
  Object.values(MARKETS).flatMap((m) => m.sizes.map((s) => [s.root, specOf(m, s)] as const))
);

const smallest = (m: MarketDef): ContractSize => m.sizes[m.sizes.length - 1] as ContractSize;

/**
 * A market in its smallest size: the unit trades are sized and judged in,
 * since it is the size that can always carry one. "NQ" comes back with the
 * micro's numbers and `root: "MNQ"`.
 */
export function getInstrument(symbol: string): InstrumentSpec {
  const key = symbol.toUpperCase();
  const market = MARKETS[key];
  if (!market) {
    const of = marketOf(key);
    throw new Error(
      of ? `"${symbol}" is a contract size of ${of}; markets are named by their full-size contract` : `Unknown market "${symbol}"`
    );
  }
  return specOf(market, smallest(market));
}

/** One contract size, by its exchange root: "MNQ", or "NQ" for the full-size Nasdaq. */
export function contractSpec(root: string): InstrumentSpec {
  const spec = INSTRUMENTS[root.toUpperCase()];
  if (!spec) throw new Error(`Unknown contract "${root}"`);
  return { ...spec };
}

/**
 * A market's full-size contract, when it also trades in a smaller one: NQ's
 * is NQ itself, beside MNQ. Null for a market with a single size.
 */
export function wholeOf(symbol: string): InstrumentSpec | null {
  const market = MARKETS[symbol.toUpperCase()];
  if (!market || market.sizes.length < 2) return null;
  return specOf(market, market.sizes[0] as ContractSize);
}

/** The market a name belongs to, given the market itself or one of its contract roots: "MNQ" is "NQ". */
export function marketOf(name: string): string | null {
  const key = name.toUpperCase();
  if (MARKETS[key]) return key;
  return INSTRUMENTS[key]?.symbol ?? null;
}

/** Round a price to the instrument's tick grid. */
export function roundToTick(price: number, tickSize: number): number {
  const ticks = Math.round(price / tickSize);
  // Avoid floating point dust like 5000.250000001
  return Number((ticks * tickSize).toFixed(10));
}

export function priceToTicks(distance: number, tickSize: number): number {
  return Math.round(Math.abs(distance) / tickSize);
}

/**
 * Broker contract names are root + month code + year digit(s), e.g. "MNQZ6".
 * Matching on the full pattern keeps "NQ" from matching "MNQ" contracts.
 */
export function contractNameMatches(root: string, name: string): boolean {
  return new RegExp(`^${root}[FGHJKMNQUVXZ]\\d{1,2}$`, "i").test(name.trim());
}

/** Every contract root of the market that `name` (a market or a root) belongs to. */
export function siblings(name: string): string[] {
  const market = MARKETS[marketOf(name) ?? ""];
  return market ? market.sizes.map((s) => s.root) : [];
}

/** The product a broker contract name such as "MNQZ6" belongs to. */
export function rootOfContractName(name: string): string | null {
  const m = /^([A-Z0-9]+?)[FGHJKMNQUVXZ]\d{1,2}$/i.exec(name.trim());
  return m ? (m[1] as string).toUpperCase() : null;
}
