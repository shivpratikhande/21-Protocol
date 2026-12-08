/**
 * What the dealer service publishes about a live table: the wire format shared
 * by `markets/scripts/dealer.ts` (which writes it) and the watch page (which reads it).
 *
 * The feed carries the GAME only: seats, cards, results. Odds, balances and
 * positions never come from the dealer; the page reads those from the pm-AMM
 * markets on Solana, which it finds from `authority` + `tableId` alone.
 *
 * Types only: this file is also compiled by the Node dealer.
 */
import type { HandResult } from "../game/blackjack";

export interface LiveConfig {
  cluster: "devnet" | "mainnet-beta";
  /** Public RPC endpoint for the page (never the dealer's private one). */
  rpcUrl: string;
  programId: string;
  collateralMint: string;
  /** Display name of the collateral, e.g. "tUSDC" for the arena's devnet test token. */
  collateralSymbol: string;
  /** Arena wallet: creator, fee recipient and resolver of every table's markets. */
  authority: string;
  /** The arena's market-maker bot, when it is running. Its trades are real swaps like anyone's. */
  crowd: string | null;
  /** True when POST /faucet hands out test funds (devnet only). */
  faucet: boolean;
}

/**
 * creating  the table's markets are being created on chain
 * live      markets exist; hands are dealt on schedule; betting is open until `endTs`
 * settling  the last hand is over; the winner is being written to the pm-AMM
 * settled   resolved on chain: winning shares can be claimed
 * failed    something went wrong; see `error`
 */
export type LiveStatus = "creating" | "live" | "settling" | "settled" | "failed";

export interface LiveHand {
  /** Dealer clock (ms) at which this hand was dealt. */
  at: number;
  result: HandResult;
}

export interface LiveTable {
  tableId: string;
  status: LiveStatus;
  /** What the dealer is doing right now, for the "creating" and "settling" screens. */
  progress: string | null;
  error: string | null;
  /** Cluster time (unix s) at which the pm-AMM stops taking bets. */
  endTs: number;
  /** The same moment on the dealer clock (ms): when the final hand is due. */
  closesAt: number;
  /** Dealer clock (ms) at which the first hand is dealt. */
  firstHandAt: number;
  /** Time between hands. */
  handMs: number;
  /** Hands dealt so far (all of them, or only those from `handsFrom` when the page asked for a tail). */
  hands: LiveHand[];
  handsFrom: number;
  handCount: number;
  /** Seats from first to last place, once the last hand is over. */
  ranking: number[] | null;
  /** sha256 of the deck seed, published before the first card. */
  seedCommit: string;
  /** The seed itself, published after settlement so anyone can replay every hand. */
  seed: string | null;
  /** Swaps the market-maker bot has made at this table. */
  crowdTrades: number;
}

export interface LiveFeed {
  /** Dealer clock (ms) when this response was built. */
  now: number;
  config: LiveConfig;
  table: LiveTable | null;
}

export interface FaucetGrant {
  sol: number;
  usdc: number;
  signature: string | null;
}
