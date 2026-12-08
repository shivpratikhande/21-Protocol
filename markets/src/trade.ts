/**
 * Bettor actions: bet (buy outcome shares), cash out (sell them back before the
 * market closes) and claim (1 USDC per winning share after settlement).
 *
 * Every one of these is a swap / claim on the pm-AMM program, signed by the
 * bettor's own wallet. The arena never holds bettor funds.
 */
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  unpackAccount,
} from "@solana/spl-token";
import { ComputeBudgetProgram, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { CU, PROTOCOL_DAO } from "@pm-amm/sdk";
import { Arena, arenaNow, requireWallet } from "./client";
import { USDC_UNIT } from "./config";
import { BuyQuote, quoteBuy, quoteSell, SellQuote, Side, snapshotMarket } from "./pricing";
import { fetchMarkets, TableMarkets } from "./tableMarkets";

export const DEFAULT_SLIPPAGE_BPS = 150;

/** A front end may not take more than this share of a bet as its platform fee (5%). */
export const MAX_PLATFORM_FEE_BPS = 500;

/**
 * The arena's own fee on a bet, on top of the pm-AMM's swap fee: a share of the
 * stake sent to `treasury` in the same transaction as the bet, so it is paid if
 * and only if the bet goes through.
 *
 * This is a front-end fee. The pm-AMM program does not enforce it: a bet sent
 * straight to the program pays only the swap fee (half of which reaches the arena
 * as market creator anyway).
 */
export interface PlatformFee {
  /** Basis points of the stake. */
  bps: number;
  treasury: PublicKey;
}

/** The platform fee on a stake, both in raw units. The fee comes out of the stake, not on top of it. */
export function platformFeeOf(stakeRaw: number, bps: number): number {
  if (!Number.isInteger(bps) || bps < 0 || bps > MAX_PLATFORM_FEE_BPS) {
    throw new Error(`platform fee of ${bps} bps is outside 0..${MAX_PLATFORM_FEE_BPS}`);
  }
  return Math.floor((stakeRaw * bps) / 10_000);
}

async function openSnapshot(arena: Arena, market: PublicKey) {
  const account = await arena.pm.fetchMarket(market);
  if (!account) throw new Error(`market ${market.toBase58()} not found`);
  const snap = snapshotMarket(market, account, arenaNow(arena));
  if (snap.resolved) throw new Error(`"${snap.name}" is already settled`);
  if (!snap.open) throw new Error(`betting on "${snap.name}" is closed`);
  return { snap, account };
}

export interface BetParams {
  market: PublicKey;
  /** "yes" backs the outcome (the agent wins); "no" bets against it. */
  side?: Side;
  /** What the bettor pays in USDC (human units, e.g. 5 = 5 USDC), platform fee included. */
  usdc: number;
  slippageBps?: number;
  /** Take this fee out of the stake and send it to the treasury with the bet. */
  platformFee?: PlatformFee;
}

export interface BetResult {
  signature: string;
  /** The swap itself: `quote.amountIn` is what reached the pool. */
  quote: BuyQuote;
  /** Raw USDC sent to the treasury (0 without a platform fee). */
  platformFee: number;
}

/** Buy outcome shares with USDC. Reverts on chain if the price moves past the slippage bound. */
export async function placeBet(arena: Arena, p: BetParams): Promise<BetResult> {
  const owner = requireWallet(arena);
  const side = p.side ?? "yes";
  const direction = side === "yes" ? "usdcToYes" : "usdcToNo";
  const { snap, account } = await openSnapshot(arena, p.market);
  const stake = Math.round(p.usdc * USDC_UNIT);
  const platformFee = p.platformFee ? platformFeeOf(stake, p.platformFee.bps) : 0;
  const quote = quoteBuy(snap, side, stake - platformFee, p.slippageBps ?? DEFAULT_SLIPPAGE_BPS);
  if (quote.sharesOut <= 0) throw new Error("bet too small for this pool");
  if (!p.platformFee || platformFee <= 0) {
    const signature = await arena.pm.send.swap(p.market, direction, quote.amountIn, quote.minSharesOut);
    return { signature, quote, platformFee: 0 };
  }

  // Fee and bet in one transaction: open whichever token accounts are missing,
  // pay the treasury, then swap. If the swap reverts, so does the fee.
  const mint = account.collateralMint;
  const { treasury } = p.platformFee;
  const holders: [PublicKey, PublicKey][] = [
    [arena.pm.yesMint(p.market), owner],
    [arena.pm.noMint(p.market), owner],
    [mint, owner],
    [mint, PROTOCOL_DAO],
    [mint, account.authority],
    [mint, treasury],
  ];
  const accounts = new Map<string, { ata: PublicKey; mint: PublicKey; holder: PublicKey }>();
  for (const [m, holder] of holders) {
    const ata = getAssociatedTokenAddressSync(m, holder, true);
    accounts.set(ata.toBase58(), { ata, mint: m, holder });
  }
  const wanted = [...accounts.values()];
  const found = await arena.connection.getMultipleAccountsInfo(wanted.map((w) => w.ata));
  const ixs: TransactionInstruction[] = [ComputeBudgetProgram.setComputeUnitLimit({ units: CU.HEAVY })];
  wanted.forEach((w, i) => {
    if (!found[i]) ixs.push(createAssociatedTokenAccountIdempotentInstruction(owner, w.ata, w.holder, w.mint));
  });
  ixs.push(
    createTransferInstruction(
      getAssociatedTokenAddressSync(mint, owner, true),
      getAssociatedTokenAddressSync(mint, treasury, true),
      owner,
      platformFee,
    ),
    await arena.pm.ix.swap({
      signer: owner,
      market: p.market,
      direction,
      amountIn: quote.amountIn,
      minOutput: quote.minSharesOut,
      creatorAuthority: account.authority,
      collateralMint: mint,
    }),
  );
  const signature = await arena.pm.sendIxs(ixs);
  return { signature, quote, platformFee };
}

/** Bet that the agent in `seat` wins the table. */
export function betOnAgent(
  arena: Arena,
  table: TableMarkets,
  seat: number,
  usdc: number,
  slippageBps?: number,
  platformFee?: PlatformFee,
) {
  const leg = table.legs[seat];
  if (!leg) throw new Error(`no seat ${seat} at table ${table.tableId}`);
  return placeBet(arena, { market: leg.market, side: "yes", usdc, slippageBps, platformFee });
}

export interface CashOutParams {
  market: PublicKey;
  side?: Side;
  /** Raw shares to sell. Default: the wallet's whole position on that side. */
  shares?: number;
  slippageBps?: number;
}

/** Sell outcome shares back to the pool for USDC while the market is still open. */
export async function cashOut(arena: Arena, p: CashOutParams): Promise<{ signature: string; quote: SellQuote }> {
  const owner = requireWallet(arena);
  const side = p.side ?? "yes";
  const { snap } = await openSnapshot(arena, p.market);
  let shares = p.shares;
  if (shares === undefined) {
    const mint = side === "yes" ? arena.pm.yesMint(p.market) : arena.pm.noMint(p.market);
    shares = (await tokenBalances(arena, [getAssociatedTokenAddressSync(mint, owner)]))[0];
  }
  if (!shares) throw new Error("no shares to sell");
  const quote = quoteSell(snap, side, shares, p.slippageBps ?? DEFAULT_SLIPPAGE_BPS);
  if (quote.usdcOut <= 0) throw new Error("position too small to sell");
  const signature = await arena.pm.send.swap(
    p.market,
    side === "yes" ? "yesToUsdc" : "noToUsdc",
    quote.sharesIn,
    quote.minUsdcOut,
  );
  return { signature, quote };
}

async function tokenBalances(arena: Arena, atas: PublicKey[]): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < atas.length; i += 100) {
    const chunk = atas.slice(i, i + 100);
    const infos = await arena.connection.getMultipleAccountsInfo(chunk);
    infos.forEach((info, j) => out.push(info ? Number(unpackAccount(chunk[j], info).amount) : 0));
  }
  return out;
}

export interface Position {
  market: PublicKey;
  kind: "winner" | "head-to-head";
  /** Human label, e.g. "Alpha wins" or "Alpha beats Beta". */
  label: string;
  /** Raw share balances. */
  yes: number;
  no: number;
}

/** Outcome-share balances of `owner` (default: the arena wallet) across a table's markets. */
export async function getPositions(arena: Arena, table: TableMarkets, owner?: PublicKey): Promise<Position[]> {
  const who = owner ?? requireWallet(arena);
  const rows: Omit<Position, "yes" | "no">[] = [
    ...table.legs.map((l) => ({ market: l.market, kind: "winner" as const, label: `${l.agent} wins` })),
    ...table.headToHead.map((h) => ({
      market: h.market,
      kind: "head-to-head" as const,
      label: `${table.legs[h.a].agent} beats ${table.legs[h.b].agent}`,
    })),
  ];
  const atas = rows.flatMap((r) => [
    getAssociatedTokenAddressSync(arena.pm.yesMint(r.market), who),
    getAssociatedTokenAddressSync(arena.pm.noMint(r.market), who),
  ]);
  const bal = await tokenBalances(arena, atas);
  return rows.map((r, i) => ({ ...r, yes: bal[2 * i], no: bal[2 * i + 1] })).filter((p) => p.yes > 0 || p.no > 0);
}

export async function collateralBalance(arena: Arena, owner?: PublicKey): Promise<number> {
  const who = owner ?? requireWallet(arena);
  const [raw] = await tokenBalances(arena, [getAssociatedTokenAddressSync(arena.config.collateralMint, who)]);
  return raw / USDC_UNIT;
}

/**
 * Claim every settled position the wallet holds at this table: winning shares
 * pay 1 USDC each, losing shares are burned, emptied token accounts are closed.
 */
export async function claimTable(
  arena: Arena,
  table: TableMarkets,
): Promise<{ signatures: string[]; claimedMarkets: number; usdcReceived: number }> {
  requireWallet(arena);
  const before = await collateralBalance(arena);
  const positions = await getPositions(arena, table);
  const signatures: string[] = [];
  const accounts = await fetchMarkets(arena, positions.map((p) => p.market));
  for (let i = 0; i < positions.length; i++) {
    if (!accounts[i]?.resolved) continue; // not settled yet
    signatures.push(await arena.pm.send.claimWinnings(positions[i].market));
  }
  const after = await collateralBalance(arena);
  return { signatures, claimedMarkets: signatures.length, usdcReceived: after - before };
}
