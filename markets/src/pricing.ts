/**
 * Odds and quotes, computed off-chain from pm-AMM market state.
 *
 * pm-AMM price:      P(YES) = Phi((y - x) / L_eff)
 * dynamic liquidity: L_eff  = L_0 * sqrt(T - t)
 *
 * x / y are the pool's YES / NO reserves. L_eff shrinks as the game clock runs
 * down, so the same bet moves the price more late in the game than early: late
 * information is worth more, and the pool gives less of it away for free.
 *
 * All amounts here are RAW 6-decimal units unless a name says "Usdc".
 */
import { PublicKey } from "@solana/web3.js";
import {
  capitalPhi,
  decodeName,
  estimateSwapOutput,
  i80f48ToNumber,
  MarketAccount,
  phi,
  poolValue,
  priceFromReserves,
  SWAP_FEE_BPS,
} from "@pm-amm/sdk";
import { Arena, arenaNow } from "./client";
import { USDC_UNIT } from "./config";
import { fetchTableAccounts, TableMarkets } from "./tableMarkets";

export type Side = "yes" | "no";

export interface MarketSnapshot {
  market: PublicKey;
  name: string;
  endTs: number;
  secondsLeft: number;
  /** Effective liquidity now, L_0 * sqrt(T - t), in raw units. */
  lEff: number;
  /** Reserves rescaled to `now` (what the program sees after its accrual step). */
  reserveYes: number;
  reserveNo: number;
  /** Probability of YES implied by the pool, 0..1. */
  priceYes: number;
  /** Pool value V(P) = L_eff * phi(Phi^-1(P)), in USDC. */
  poolValueUsdc: number;
  /** Swaps are accepted only while this is true. */
  open: boolean;
  resolved: boolean;
  winningSide: Side | null;
}

const nowSecs = () => Math.floor(Date.now() / 1000);

export function snapshotMarket(market: PublicKey, m: MarketAccount, now: number = nowSecs()): MarketSnapshot {
  const endTs = m.endTs.toNumber();
  const lZero = i80f48ToNumber(m.lZero);
  const secondsLeft = Math.max(endTs - now, 0);
  const lEff = lZero * Math.sqrt(Math.max(endTs - now, 1));
  // Stored reserves are as of the last accrual; the program rescales them with
  // L_eff before every swap (price is unchanged by the rescale).
  const lLast = lZero * Math.sqrt(Math.max(endTs - m.lastAccrualTs.toNumber(), 1));
  const scale = lLast > 0 ? lEff / lLast : 1;
  const reserveYes = i80f48ToNumber(m.reserveYes) * scale;
  const reserveNo = i80f48ToNumber(m.reserveNo) * scale;
  const resolved = m.resolved;
  const winningSide: Side | null = m.winningSide === 1 ? "yes" : m.winningSide === 2 ? "no" : null;
  // A settled market has no pool left to price from: its probability is the result.
  const priceYes = resolved && winningSide
    ? (winningSide === "yes" ? 1 : 0)
    : lEff > 0 ? priceFromReserves(reserveYes, reserveNo, lEff) : 0.5;
  return {
    market,
    name: decodeName(m.name),
    endTs,
    secondsLeft,
    lEff,
    reserveYes,
    reserveNo,
    priceYes,
    poolValueUsdc: !resolved && lEff > 0 ? poolValue(priceYes, lEff) / USDC_UNIT : 0,
    open: !resolved && secondsLeft > 0 && lZero > 0,
    resolved,
    winningSide,
  };
}

/**
 * The same pool a little later: liquidity has decayed and the reserves with it,
 * the price has not moved. Lets a page keep quoting between two reads of the chain.
 */
export function snapshotAt<S extends MarketSnapshot>(s: S, now: number): S {
  if (s.resolved || s.lEff <= 0) return s;
  const secondsLeft = Math.max(s.endTs - now, 0);
  const scale = Math.sqrt(Math.max(s.endTs - now, 1) / Math.max(s.secondsLeft, 1));
  return {
    ...s,
    secondsLeft,
    lEff: s.lEff * scale,
    reserveYes: s.reserveYes * scale,
    reserveNo: s.reserveNo * scale,
    poolValueUsdc: s.poolValueUsdc * scale,
    open: s.open && secondsLeft > 0,
  };
}

export interface BuyQuote {
  side: Side;
  /** USDC leaving the bettor's wallet (raw). */
  amountIn: number;
  /** 2% pm-AMM fee taken from the input: half to the protocol DAO, half to the arena. */
  fee: number;
  /** Outcome shares received (raw). Each pays 1 USDC if the side wins. */
  sharesOut: number;
  /** Pass as `min_output`: the swap reverts below this. */
  minSharesOut: number;
  /** All-in price per share, fee included. */
  avgPrice: number;
  priceBefore: number;
  priceAfter: number;
  /** USDC received if the bet wins (= sharesOut) and the profit over the stake. */
  payoutIfWin: number;
  profitIfWin: number;
}

/** Quote buying `side` with `amountIn` raw USDC. */
export function quoteBuy(s: MarketSnapshot, side: Side, amountIn: number, slippageBps = 100): BuyQuote {
  const fee = Math.floor((amountIn * SWAP_FEE_BPS) / 10_000);
  const est = estimateSwapOutput(s.reserveYes, s.reserveNo, s.lEff, amountIn - fee, side);
  const sharesOut = Math.floor(est.output);
  const yesAfter = est.priceAfter;
  return {
    side,
    amountIn,
    fee,
    sharesOut,
    minSharesOut: Math.floor((sharesOut * (10_000 - slippageBps)) / 10_000),
    avgPrice: sharesOut > 0 ? amountIn / sharesOut : 0,
    priceBefore: side === "yes" ? s.priceYes : 1 - s.priceYes,
    priceAfter: side === "yes" ? yesAfter : 1 - yesAfter,
    payoutIfWin: sharesOut,
    profitIfWin: sharesOut - amountIn,
  };
}

export interface SellQuote {
  side: Side;
  sharesIn: number;
  /** USDC received after the 2% fee (raw). */
  usdcOut: number;
  fee: number;
  minUsdcOut: number;
  priceBefore: number;
  priceAfter: number;
}

/**
 * Quote cashing out `sharesIn` raw shares of `side` before the market closes.
 * Selling has a closed form on the pm-AMM curve: the new z is the old one
 * shifted by sharesIn / L_eff (same formula the program uses).
 */
export function quoteSell(s: MarketSnapshot, side: Side, sharesIn: number, slippageBps = 100): SellQuote {
  const z0 = (s.reserveNo - s.reserveYes) / s.lEff;
  const z = Math.max(-6, Math.min(6, side === "yes" ? z0 - sharesIn / s.lEff : z0 + sharesIn / s.lEff));
  const g = z * capitalPhi(z) + phi(z);
  const yNew = s.lEff * g;
  const xNew = s.lEff * (g - z);
  const gross = Math.max(0, Math.floor(side === "yes" ? s.reserveNo - yNew : s.reserveYes - xNew));
  const fee = Math.floor((gross * SWAP_FEE_BPS) / 10_000);
  const usdcOut = gross - fee;
  const yesAfter = capitalPhi(z);
  return {
    side,
    sharesIn,
    usdcOut,
    fee,
    minUsdcOut: Math.floor((usdcOut * (10_000 - slippageBps)) / 10_000),
    priceBefore: side === "yes" ? s.priceYes : 1 - s.priceYes,
    priceAfter: side === "yes" ? yesAfter : 1 - yesAfter,
  };
}

export interface AgentOdds extends MarketSnapshot {
  seat: number;
  agent: string;
  /**
   * Win probability normalised across the table. Each leg is its own pm-AMM
   * pool, so raw YES prices need not sum to exactly 1; this is what the
   * leaderboard should display.
   */
  winProbability: number;
}

export interface TableOdds {
  tableId: string;
  endTs: number;
  secondsLeft: number;
  agents: AgentOdds[];
  /** Sum of raw YES prices across legs (1.00 = perfectly coherent). */
  priceSum: number;
  headToHead: (MarketSnapshot & { a: number; b: number })[];
}

/** A table's odds from its market accounts (legs first, then head-to-heads). */
function oddsFromAccounts(
  table: TableMarkets,
  accounts: { legs: (MarketAccount | null)[]; headToHead: (MarketAccount | null)[] },
  now: number,
): TableOdds {
  const legs = table.legs.map((leg, i) => {
    const m = accounts.legs[i];
    if (!m) throw new Error(`leg market for seat ${leg.seat} not found on chain`);
    return { ...snapshotMarket(leg.market, m, now), seat: leg.seat, agent: leg.agent };
  });
  const priceSum = legs.reduce((acc, l) => acc + l.priceYes, 0);
  const headToHead = table.headToHead.flatMap((h, i) => {
    const m = accounts.headToHead[i];
    return m ? [{ ...snapshotMarket(h.market, m, now), a: h.a, b: h.b }] : [];
  });
  return {
    tableId: table.tableId,
    endTs: table.endTs,
    secondsLeft: Math.max(table.endTs - now, 0),
    agents: legs.map((l) => ({ ...l, winProbability: priceSum > 0 ? l.priceYes / priceSum : 0 })),
    priceSum,
    headToHead,
  };
}

export async function getTableOdds(arena: Arena, table: TableMarkets, now: number = arenaNow(arena)): Promise<TableOdds> {
  return oddsFromAccounts(table, await fetchTableAccounts(arena, table), now);
}

/**
 * Live odds for the watch page: calls `onOdds` now and again whenever any of the
 * table's pools changes on chain. Returns an unsubscribe function.
 *
 * The table is read once; after that each update is decoded from the account
 * data the RPC node pushes with the notification, so following a busy table
 * costs no further requests.
 */
export function watchTableOdds(
  arena: Arena,
  table: TableMarkets,
  onOdds: (odds: TableOdds) => void,
  onError: (err: unknown) => void = () => {},
): () => void {
  let stopped = false;
  let accounts: { legs: (MarketAccount | null)[]; headToHead: (MarketAccount | null)[] } | null = null;
  const emit = () => {
    if (stopped || !accounts) return;
    try {
      onOdds(oddsFromAccounts(table, accounts, arenaNow(arena)));
    } catch (err) {
      onError(err);
    }
  };
  const follow = (market: PublicKey, store: (m: MarketAccount) => void) =>
    arena.connection.onAccountChange(
      market,
      (info) => {
        if (!accounts) return; // the first read is still on its way and will see this change
        try {
          store(arena.pm.program.coder.accounts.decode("market", info.data) as MarketAccount);
          emit();
        } catch (err) {
          onError(err);
        }
      },
      "confirmed",
    );
  const subs = [
    ...table.legs.map((l, i) => follow(l.market, (m) => (accounts!.legs[i] = m))),
    ...table.headToHead.map((h, i) => follow(h.market, (m) => (accounts!.headToHead[i] = m))),
  ];
  fetchTableAccounts(arena, table).then((first) => {
    accounts = first;
    emit();
  }, onError);
  return () => {
    stopped = true;
    for (const id of subs) void arena.connection.removeAccountChangeListener(id);
  };
}
