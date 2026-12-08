/**
 * Cluster + collateral configuration for Agent Arena's betting markets.
 *
 * The pm-AMM program has the SAME program id on devnet and mainnet-beta, so the
 * only things that separate "test money" from "real money" are the RPC URL and
 * the collateral mint. Everything here is explicit about both, and mainnet is
 * refused unless ARENA_ALLOW_MAINNET=yes is set.
 */
import { clusterApiUrl, PublicKey } from "@solana/web3.js";

export type ArenaCluster = "devnet" | "mainnet-beta";

/** $PREDICT pm-AMM program (devnet + mainnet-beta). */
export const PM_AMM_PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");

/** Every collateral we support is a 6-decimal USDC variant. */
export const USDC_DECIMALS = 6;
export const USDC_UNIT = 10 ** USDC_DECIMALS;

export const COLLATERAL_MINTS = {
  devnet: {
    /** pm-AMM's mock USDC: what its faucet, reference app and burner-wallet kit use. */
    musdc: new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"),
    /** Circle's devnet USDC (faucet.circle.com). Usable because a market accepts any SPL mint. */
    circle: new PublicKey("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"),
  },
  "mainnet-beta": {
    /** Real USDC (Circle). */
    usdc: new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
  },
} as const;

/** pm-AMM devnet faucet: 1,000 mUSDC (+ a little devnet SOL) per wallet per hour. */
export const PM_AMM_DEVNET_FAUCET = "https://pm-amm-devnet.vercel.app/api/faucet";

export interface ArenaConfig {
  cluster: ArenaCluster;
  rpcUrl: string;
  programId: PublicKey;
  collateralMint: PublicKey;
  /** Human label for logs: "mUSDC", "USDC (Circle devnet)", "USDC". */
  collateralSymbol: string;
}

function resolveCollateral(cluster: ArenaCluster, raw: string | undefined): [PublicKey, string] {
  const choice = (raw ?? "").trim();
  if (cluster === "mainnet-beta") {
    if (choice && choice.toLowerCase() !== "usdc") return [new PublicKey(choice), "custom"];
    return [COLLATERAL_MINTS["mainnet-beta"].usdc, "USDC"];
  }
  switch (choice.toLowerCase()) {
    case "":
    case "musdc":
      return [COLLATERAL_MINTS.devnet.musdc, "mUSDC"];
    case "circle":
    case "usdc":
      return [COLLATERAL_MINTS.devnet.circle, "USDC (Circle devnet)"];
    default:
      return [new PublicKey(choice), "custom"];
  }
}

/**
 * Build the config from environment variables (all optional):
 *
 *   ARENA_CLUSTER          devnet (default) | mainnet-beta
 *   ARENA_RPC_URL          RPC endpoint (default: public endpoint of the cluster)
 *   ARENA_COLLATERAL       devnet: musdc (default) | circle | <mint address>
 *   ARENA_KEYPAIR          keypair file, Node only: see src/node.ts
 *   ARENA_ALLOW_MAINNET    must be "yes" to run against mainnet-beta
 */
export function loadConfig(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): ArenaConfig {
  const cluster = (env.ARENA_CLUSTER ?? "devnet") as ArenaCluster;
  if (cluster !== "devnet" && cluster !== "mainnet-beta") {
    throw new Error(`ARENA_CLUSTER must be "devnet" or "mainnet-beta" (got "${cluster}")`);
  }
  if (cluster === "mainnet-beta" && env.ARENA_ALLOW_MAINNET !== "yes") {
    throw new Error(
      "Refusing to run on mainnet-beta: this moves real USDC. Set ARENA_ALLOW_MAINNET=yes to confirm.",
    );
  }
  const [collateralMint, collateralSymbol] = resolveCollateral(cluster, env.ARENA_COLLATERAL);
  return {
    cluster,
    rpcUrl: env.ARENA_RPC_URL ?? clusterApiUrl(cluster),
    programId: PM_AMM_PROGRAM_ID,
    collateralMint,
    collateralSymbol,
  };
}

export function explorerTx(signature: string, cluster: ArenaCluster): string {
  return `https://solscan.io/tx/${signature}${cluster === "devnet" ? "?cluster=devnet" : ""}`;
}

export function explorerAccount(address: PublicKey | string, cluster: ArenaCluster): string {
  return `https://solscan.io/account/${address.toString()}${cluster === "devnet" ? "?cluster=devnet" : ""}`;
}
