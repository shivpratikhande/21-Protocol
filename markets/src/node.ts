/**
 * Node-only helpers (dealer service, scripts): keypair files and a signing arena.
 * Not exported from the browser entry point.
 */
import { AnchorProvider, Wallet } from "@anchor-lang/core";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";
import { Arena, arenaFromProvider } from "./client";
import { ArenaCluster, ArenaConfig, loadConfig } from "./config";

const REPO_ROOT = path.resolve(__dirname, "..", "..");

/** ARENA_KEYPAIR, else <repo>/.keys/<devnet|mainnet>-wallet.json (gitignored). */
export function defaultKeypairPath(cluster: ArenaCluster): string {
  return (
    process.env.ARENA_KEYPAIR ??
    path.join(REPO_ROOT, ".keys", `${cluster === "devnet" ? "devnet" : "mainnet"}-wallet.json`)
  );
}

export function loadKeypair(file: string): Keypair {
  if (!fs.existsSync(file)) throw new Error(`Keypair file not found: ${file}`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))));
}

/** <repo>/.keys/<devnet|mainnet>-treasury.json (gitignored): the devnet dealer creates it on first run. */
export function treasuryKeypairPath(cluster: ArenaCluster): string {
  return path.join(REPO_ROOT, ".keys", `${cluster === "devnet" ? "devnet" : "mainnet"}-treasury.json`);
}

/**
 * <repo>/.keys/<devnet|mainnet>-escrow.json (gitignored), or ARENA_ESCROW_KEYPAIR:
 * the wallet that holds agents' seat fees while a table plays. The dealer signs
 * prizes and refunds with it, so unlike the treasury it needs the key.
 */
export function escrowKeypairPath(cluster: ArenaCluster): string {
  return process.env.ARENA_ESCROW_KEYPAIR ?? path.join(REPO_ROOT, ".keys", `${cluster === "devnet" ? "devnet" : "mainnet"}-escrow.json`);
}

/**
 * The wallet that collects the platform fee on bets: ARENA_TREASURY (an address:
 * the key can stay offline), else the wallet in the treasury keypair file. Null
 * when neither exists.
 */
export function treasuryAddress(cluster: ArenaCluster): PublicKey | null {
  const fromEnv = process.env.ARENA_TREASURY?.trim();
  if (fromEnv) return new PublicKey(fromEnv);
  const file = treasuryKeypairPath(cluster);
  return fs.existsSync(file) ? loadKeypair(file).publicKey : null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A fetch that paces JSON-RPC calls and backs off on HTTP 429. The public Solana
 * endpoints allow roughly 40 requests per method and 40 new connections per 10 s
 * per IP; a table touches several accounts at once and trips that easily.
 */
function pacedFetch(requestsPerSecond: number, maxConcurrent = 4): typeof fetch {
  const gap = 1000 / requestsPerSecond;
  let nextSlot = 0;
  let active = 0;
  const waiting: (() => void)[] = [];
  const acquire = async () => {
    while (active >= maxConcurrent) await new Promise<void>((r) => waiting.push(r));
    active++;
    const now = Date.now();
    const at = Math.max(now, nextSlot);
    nextSlot = at + gap;
    if (at > now) await sleep(at - now);
  };
  const release = () => {
    active--;
    waiting.shift()?.();
  };
  return async (input, init) => {
    for (let attempt = 0; ; attempt++) {
      await acquire();
      let res: Response;
      try {
        res = await fetch(input, init);
      } finally {
        release();
      }
      if (res.status !== 429 || attempt >= 6) return res;
      const retryAfter = Number(res.headers.get("retry-after"));
      await sleep(Math.min(retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt, 10_000));
    }
  };
}

/**
 * One paced connection for a process. Share it between every arena you build
 * (house, bettors) so they draw on the same rate budget. ARENA_RPC_RPS overrides
 * the pace: default 4/s on the public endpoints, 20/s on a private RPC.
 */
export function createConnection(config: ArenaConfig = loadConfig()): Connection {
  const isPublic = /api\.(devnet|testnet|mainnet-beta)\.solana\.com/.test(config.rpcUrl);
  const rps = Number(process.env.ARENA_RPC_RPS ?? (isPublic ? 4 : 20));
  return new Connection(config.rpcUrl, {
    commitment: "confirmed",
    fetch: pacedFetch(rps) as never,
    disableRetryOnRateLimit: true, // pacedFetch already retries
  });
}

export function arenaFromKeypair(
  keypair: Keypair,
  config: ArenaConfig = loadConfig(),
  connection: Connection = createConnection(config),
): Arena {
  const provider = new AnchorProvider(connection, new Wallet(keypair), { commitment: "confirmed" });
  return arenaFromProvider(provider, config);
}
