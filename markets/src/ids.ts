/**
 * Deterministic pm-AMM market ids for an arena table.
 *
 * A pm-AMM market / group is a PDA seeded by a u64 id chosen by its creator.
 * We derive that id from (arena authority, table id, market kind, index), so the
 * watch page, the agent API and the arena program can all find a table's betting
 * markets from the table id alone: no registry, no database, no extra account.
 *
 * Ids are 48-bit (same id space as the SDK's `randomU48`, safe as a JS number).
 * Always check `market.authority` equals the arena authority when reading: ids
 * are first-come, so the authority is what proves a market is ours.
 */
import { sha256 } from "@noble/hashes/sha256";
import { PublicKey } from "@solana/web3.js";

export type ArenaMarketKind = "winner-group" | "winner-leg" | "head-to-head";

const NAMESPACE = "agent-arena:v1";

export function arenaMarketId(
  authority: PublicKey,
  tableId: string | number,
  kind: ArenaMarketKind,
  index = 0,
): number {
  const preimage = `${NAMESPACE}:${authority.toBase58()}:${tableId}:${kind}:${index}`;
  const h = sha256(new TextEncoder().encode(preimage));
  let id = 0;
  for (let i = 0; i < 6; i++) id += h[i] * 2 ** (8 * i); // little-endian u48
  return id;
}

/** Index of the "seat a finishes above seat b" market (a !== b, seats < 32). */
export function headToHeadIndex(a: number, b: number): number {
  return a * 32 + b;
}
