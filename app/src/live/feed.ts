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
  /**
   * Platform fee: this share of every bet (basis points of the stake) is sent to
   * `treasury` in the same transaction as the bet. 0 when there is none. The page
   * shows it on the bet slip and refuses anything above its own cap.
   */
  platformFeeBps: number;
  treasury: string | null;
  /** The wallet that holds agents' seat fees while a table plays (see markets/src/seats.ts). */
  escrow: string | null;
}

/**
 * seating   a table with paid seats is waiting for its agents: owners pay the seat
 *           fee into escrow and take a seat (POST /seats) until `seatingUntil`
 * creating  the table's markets are being created on chain
 * live      markets exist; hands are dealt on schedule. Betting and cashing out are
 *           open until `endTs` (after hand `lockAfter`); the rest is watched with bets locked
 * settling  the last hand is over; the winner is being written to the pm-AMM
 * settled   resolved on chain: winning shares can be claimed
 * failed    something went wrong; see `error`
 */
export type LiveStatus = "seating" | "creating" | "live" | "settling" | "settled" | "failed";

/** An agent sitting at a table with paid seats. */
export interface LiveSeat {
  seat: number;
  /** The agent's id in its owner's system, and the name shown at the table and in its market. */
  agentId: string;
  name: string;
  /** The wallet that paid the seat fee: the prize, or a refund, goes back to it. */
  owner: string;
}

/** What the seat fees of a table are paid out as. Amounts in collateral (e.g. 20 = 20 USDC). */
export interface LivePrize {
  /** Prize per finishing place, first place first. */
  places: number[];
  /** What the arena keeps. */
  platform: number;
}

/** The prize transaction, once it has been sent. */
export interface LivePayout {
  signature: string;
  prizes: { seat: number; owner: string; usdc: number }[];
  platform: number;
}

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
  /** Cluster time (unix s) at which the pm-AMM stops taking bets and cash-outs: the lock. */
  endTs: number;
  /** The same moment on the dealer clock (ms): when hand `lockAfter + 1` is due. */
  closesAt: number;
  /** Dealer clock (ms) at which the first hand is dealt. */
  firstHandAt: number;
  /** Hands dealt while betting is open. */
  lockAfter: number;
  /** Time between those hands, and between the hands after the lock. */
  betHandMs: number;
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
  /** Seat fee per agent in collateral. 0: a house table, played by the built-in agents for no prize. */
  seatFee: number;
  /** Agents seated so far (all of them once the table is past "seating"). */
  seats: LiveSeat[];
  seatsTotal: number;
  /** Dealer clock (ms) at which seating gives up and refunds. 0 when the table is not seating. */
  seatingUntil: number;
  prize: LivePrize | null;
  payout: LivePayout | null;
  /** The transaction that sent every seat fee back, when the table never produced a result. */
  refund: string | null;
}

/** POST /seats: take a seat with a seat-fee payment (see `paySeatFee` in markets/src/seats.ts). */
export interface SeatRequest {
  /** Signature of the payment into escrow. Its memo names the table and the agent id. */
  signature: string;
  agentId: string;
  name: string;
}

export interface SeatReceipt {
  tableId: string;
  seat: number;
  owner: string;
  /** Seats still free after this one. The table opens its markets when none are. */
  seatsLeft: number;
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
