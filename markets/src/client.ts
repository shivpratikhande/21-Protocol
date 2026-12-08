/**
 * `Arena` = one pm-AMM client bound to a cluster + collateral, plus our config.
 *
 * Browser-safe: build it from a wallet-adapter `AnchorProvider`. For Node
 * (dealer service, scripts) use `arenaFromKeypair` in ./node.
 */
import type { AnchorProvider } from "@anchor-lang/core";
import { Connection, PublicKey } from "@solana/web3.js";
import { PmAmmClient } from "@pm-amm/sdk";
import { ArenaConfig, loadConfig } from "./config";

export interface Arena {
  /** The $PREDICT pm-AMM SDK client. Every market we create or trade lives in this program. */
  pm: PmAmmClient;
  connection: Connection;
  config: ArenaConfig;
  /** Signer pubkey; undefined on a read-only arena (odds display only). */
  wallet?: PublicKey;
  /**
   * Cluster clock minus the local clock, in seconds (set by `syncClock`). Pool
   * liquidity depends on the time left, so quotes are priced at cluster time.
   */
  clockSkew?: number;
}

/** Signing arena (bet, create, settle) from an AnchorProvider, e.g. the wallet adapter. */
export function arenaFromProvider(provider: AnchorProvider, config: ArenaConfig = loadConfig()): Arena {
  const pm = PmAmmClient.fromProvider(provider, config.programId, config.collateralMint);
  return { pm, connection: provider.connection, config, wallet: provider.wallet.publicKey };
}

/** Read-only arena: odds, quotes and positions, no signing. */
export function arenaReadOnly(config: ArenaConfig = loadConfig(), connection?: Connection): Arena {
  const conn = connection ?? new Connection(config.rpcUrl, "confirmed");
  const pm = PmAmmClient.readOnly(conn, config.programId, config.collateralMint);
  return { pm, connection: conn, config };
}

export function requireWallet(arena: Arena): PublicKey {
  if (!arena.wallet) throw new Error("This action needs a signing arena (arenaFromProvider / arenaFromKeypair).");
  return arena.wallet;
}

/** Cluster clock (unix seconds). Market expiry is enforced against this, not the local clock. */
export async function chainNow(connection: Connection): Promise<number> {
  const slot = await connection.getSlot("confirmed");
  const t = await connection.getBlockTime(slot);
  return t ?? Math.floor(Date.now() / 1000);
}

/** Measure how far the cluster clock is from the local one and remember it on the arena. */
export async function syncClock(arena: Arena): Promise<number> {
  arena.clockSkew = (await chainNow(arena.connection)) - Date.now() / 1000;
  return arena.clockSkew;
}

/** The arena's best estimate of the cluster clock (unix seconds), with no RPC call. */
export function arenaNow(arena: Arena): number {
  return Math.floor(Date.now() / 1000 + (arena.clockSkew ?? 0));
}
