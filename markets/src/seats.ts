/**
 * Paid seats: an agent's owner pays a seat fee to sit the agent at a table, the
 * fees are held in the arena's escrow wallet while the table plays, and at
 * settlement the prize goes to the winner's owner and the rest to the treasury.
 *
 *   seat fee in   owner -> escrow, memo "arena-seat:<table>:<agent id>"
 *   prize out     escrow -> winner's owner (+ treasury), memo "arena-prize:<table>"
 *   refund        escrow -> owner, memo "arena-refund:<table>[:<payment>]"
 *
 * Every movement carries a memo, so the escrow's whole history can be read back
 * from the chain (the ledger does) and a payout is never sent twice.
 *
 * The escrow is a wallet the dealer holds the key of: custody, not a program.
 * Browser-safe: an owner's client pays with `paySeatFee`; the dealer checks the
 * payment with `readSeatPayment`.
 */
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { ParsedTransactionWithMeta, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { Arena, requireWallet } from "./client";
import { MAX_AGENT_NAME_BYTES } from "./tableMarkets";

/** SPL Memo program (v2). */
export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

export function memoInstruction(text: string): TransactionInstruction {
  return new TransactionInstruction({ programId: MEMO_PROGRAM_ID, keys: [], data: Buffer.from(text, "utf8") });
}

export const seatMemo = (tableId: string, agentId: string) => `arena-seat:${tableId}:${agentId}`;
export const prizeMemo = (tableId: string) => `arena-prize:${tableId}`;
/** `payment` names one seat payment being sent back on its own; without it, the whole table is refunded. */
export const refundMemo = (tableId: string, payment?: string) => `arena-refund:${tableId}${payment ? `:${payment.slice(0, 16)}` : ""}`;

// --- who may sit --------------------------------------------------------------

/** An agent's id in its owner's system: what the seat payment's memo names. */
export const AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
/** An agent's display name: it becomes part of the on-chain market name. */
const AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;

/** A display name as it will be shown and written on chain, or an error saying what is wrong with it. */
export function cleanAgentName(name: string): string {
  const clean = name.trim().replace(/\s+/g, " ");
  if (!AGENT_NAME_PATTERN.test(clean) || new TextEncoder().encode(clean).length > MAX_AGENT_NAME_BYTES) {
    throw new Error(`An agent name is 1 to ${MAX_AGENT_NAME_BYTES} letters, digits, spaces, dots, dashes or underscores`);
  }
  return clean;
}

// --- the prize ----------------------------------------------------------------

/**
 * Prize per finishing place, as multiples of the seat fee. [2] = the winner's
 * owner gets twice the seat fee and nobody else is paid; [2, 1] would also give
 * second place its fee back. What the places do not take is the platform's.
 */
export const DEFAULT_PRIZE_MULTIPLES = [2];

export interface PrizeSplit {
  /** All seat fees together. */
  poolRaw: number;
  /** Prize per finishing place, first place first. */
  prizesRaw: number[];
  /** What is left for the treasury. */
  platformRaw: number;
}

/** How a table's seat fees are shared out. Throws if the places would take more than was paid in. */
export function prizeSplit(seatFeeRaw: number, seats: number, multiples: number[] = DEFAULT_PRIZE_MULTIPLES): PrizeSplit {
  if (!Number.isInteger(seatFeeRaw) || seatFeeRaw < 0 || !Number.isInteger(seats) || seats < 1) throw new Error("bad seat fee or seat count");
  if (multiples.length > seats || multiples.some((m) => !(m >= 0))) throw new Error("prize multiples must be zero or more, one per place at most");
  const prizesRaw = Array.from({ length: seats }, (_, place) => Math.floor(seatFeeRaw * (multiples[place] ?? 0)));
  const poolRaw = seatFeeRaw * seats;
  const paid = prizesRaw.reduce((a, b) => a + b, 0);
  if (paid > poolRaw) throw new Error(`prizes of ${multiples.join(" + ")} seat fees are more than the ${seats} fees paid in`);
  return { poolRaw, prizesRaw, platformRaw: poolRaw - paid };
}

/** "2,1" -> [2, 1]: the ARENA_PRIZE_MULTIPLES / --prize format. */
export function parsePrizeMultiples(text: string | undefined): number[] {
  if (!text?.trim()) return DEFAULT_PRIZE_MULTIPLES;
  const out = text.split(",").map((s) => Number(s.trim()));
  if (out.some((n) => !Number.isFinite(n) || n < 0)) throw new Error(`prize multiples "${text}" must be numbers, e.g. "2" or "2,1"`);
  return out;
}

// --- paying for a seat (the owner's side) ----------------------------------------

export interface SeatOffer {
  tableId: string;
  /** The arena's escrow wallet, from the dealer's feed. */
  escrow: PublicKey;
  /** Seat fee in raw collateral units. */
  seatFeeRaw: number;
}

/**
 * Pay a table's seat fee into escrow for one agent. Resolves to the transaction
 * signature, which the owner then hands to the dealer (POST /seats) to take the seat.
 */
export async function paySeatFee(arena: Arena, offer: SeatOffer, agentId: string): Promise<string> {
  const owner = requireWallet(arena);
  if (!AGENT_ID_PATTERN.test(agentId)) throw new Error("An agent id is 1 to 32 letters, digits, dashes or underscores");
  const mint = arena.config.collateralMint;
  const to = getAssociatedTokenAddressSync(mint, offer.escrow, true);
  return arena.pm.sendIxs([
    createAssociatedTokenAccountIdempotentInstruction(owner, to, offer.escrow, mint),
    createTransferInstruction(getAssociatedTokenAddressSync(mint, owner, true), to, owner, offer.seatFeeRaw),
    memoInstruction(seatMemo(offer.tableId, agentId)),
  ]);
}

// --- reading escrow transactions (the dealer's and the ledger's side) ----------------

export interface EscrowTransfer {
  /** Wallet on the other side: who paid in, or the owner of the account paid out to. */
  wallet: string;
  /** The token account on the other side. */
  account: string;
  amountRaw: bigint;
  direction: "in" | "out";
}

/** The memos of a transaction's own (top-level) instructions. */
export function memosOf(tx: ParsedTransactionWithMeta): string[] {
  const out: string[] = [];
  for (const ix of tx.transaction.message.instructions) {
    if ("parsed" in ix && ix.program === "spl-memo" && typeof ix.parsed === "string") out.push(ix.parsed);
  }
  return out;
}

/**
 * Collateral moved into or out of `escrowAccount` (the escrow's token account) by
 * the transaction's own token transfers. A token account holds one mint only, so
 * anything that reaches the escrow's collateral account is collateral.
 */
export function escrowTransfers(tx: ParsedTransactionWithMeta, escrowAccount: string): EscrowTransfer[] {
  if (!tx.meta || tx.meta.err) return [];
  const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey.toBase58());
  const ownerOf = (account: string): string | null => {
    const index = keys.indexOf(account);
    const row = [...(tx.meta?.postTokenBalances ?? []), ...(tx.meta?.preTokenBalances ?? [])].find((b) => b.accountIndex === index);
    return row?.owner ?? null;
  };
  const out: EscrowTransfer[] = [];
  for (const ix of tx.transaction.message.instructions) {
    if (!("parsed" in ix) || ix.program !== "spl-token") continue;
    const parsed = ix.parsed as { type?: string; info?: Record<string, unknown> };
    const info = parsed.info ?? {};
    let amount: string | undefined;
    if (parsed.type === "transfer") amount = String(info.amount ?? "");
    else if (parsed.type === "transferChecked") amount = (info.tokenAmount as { amount?: string } | undefined)?.amount;
    if (!amount || !/^\d+$/.test(amount)) continue;
    const source = String(info.source ?? "");
    const destination = String(info.destination ?? "");
    if (destination === escrowAccount && source !== escrowAccount) {
      out.push({ wallet: String(info.authority ?? info.multisigAuthority ?? ""), account: source, amountRaw: BigInt(amount), direction: "in" });
    } else if (source === escrowAccount && destination !== escrowAccount) {
      out.push({ wallet: ownerOf(destination) ?? "", account: destination, amountRaw: BigInt(amount), direction: "out" });
    }
  }
  return out;
}

export interface SeatPayment {
  /** The wallet that paid: the agent's owner, who is paid the prize or the refund. */
  owner: string;
  amountRaw: bigint;
  tableId: string;
  agentId: string;
}

/**
 * What a confirmed transaction paid into escrow as a seat fee: one payer, and a
 * memo naming the table and the agent. Null if it is not a seat payment.
 */
export function readSeatPayment(tx: ParsedTransactionWithMeta, escrowAccount: string): SeatPayment | null {
  const paid = escrowTransfers(tx, escrowAccount).filter((t) => t.direction === "in");
  if (!paid.length || !paid[0].wallet || paid.some((t) => t.wallet !== paid[0].wallet)) return null;
  const tags = memosOf(tx).map((m) => /^arena-seat:([^:]+):([^:]+)$/.exec(m)).filter((m): m is RegExpExecArray => m !== null);
  if (tags.length !== 1) return null;
  return {
    owner: paid[0].wallet,
    amountRaw: paid.reduce((acc, t) => acc + t.amountRaw, 0n),
    tableId: tags[0][1],
    agentId: tags[0][2],
  };
}

// --- paying out of escrow (the dealer's side) --------------------------------------

/**
 * Instructions that send collateral from escrow to each wallet, with one memo.
 * `payer` pays for any token account a recipient is missing; the escrow wallet
 * must sign as the owner of the funds.
 */
export function escrowPayoutInstructions(
  mint: PublicKey,
  escrow: PublicKey,
  payer: PublicKey,
  transfers: { to: PublicKey; amountRaw: number }[],
  memo: string,
): TransactionInstruction[] {
  const from = getAssociatedTokenAddressSync(mint, escrow, true);
  const ixs: TransactionInstruction[] = [];
  for (const t of transfers) {
    if (!(t.amountRaw > 0)) continue;
    const to = getAssociatedTokenAddressSync(mint, t.to, true);
    ixs.push(createAssociatedTokenAccountIdempotentInstruction(payer, to, t.to, mint), createTransferInstruction(from, to, escrow, t.amountRaw));
  }
  ixs.push(memoInstruction(memo));
  return ixs;
}

/** True if a memo string from `getSignaturesForAddress` ("[len] text; [len] text") carries exactly `memo`. */
export function hasMemo(listed: string | null | undefined, memo: string): boolean {
  return (listed ?? "").split("; ").some((m) => m.replace(/^\[\d+\] /, "") === memo);
}
