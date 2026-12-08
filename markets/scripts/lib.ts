/** Shared helpers for the Node scripts. */
import { LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  Arena,
  ArenaConfig,
  COLLATERAL_MINTS,
  PM_AMM_DEVNET_FAUCET,
  TableOdds,
  USDC_UNIT,
} from "../src";

/** Load markets/.env (DATABASE_URL, ARENA_*) without overriding variables already set. */
export function loadDotEnv(): void {
  const file = path.resolve(__dirname, "..", ".env");
  if (fs.existsSync(file)) process.loadEnvFile(file);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const usd = (raw: number) => (raw / USDC_UNIT).toFixed(2);
export const pct = (p: number) => `${(p * 100).toFixed(1)}%`;

/** `--key value` and `--flag` arguments. */
export function parseArgs(argv: string[]): { cmd: string; args: Record<string, string> } {
  const [cmd = "help", ...rest] = argv;
  const args: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith("--")) continue;
    const key = rest[i].slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      args[key] = next;
      i++;
    } else {
      args[key] = "true";
    }
  }
  return { cmd, args };
}

export function need(args: Record<string, string>, key: string): string {
  if (args[key] === undefined) throw new Error(`missing --${key}`);
  return args[key];
}

async function tokenBalance(arena: Arena, mint: PublicKey, owner: PublicKey): Promise<number> {
  try {
    const r = await arena.connection.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, owner));
    return Number(r.value.uiAmount ?? 0);
  } catch {
    return 0; // no token account yet
  }
}

export interface Balances {
  sol: number;
  collateral: number;
}

export async function balances(arena: Arena, owner: PublicKey): Promise<Balances> {
  const [lamports, collateral] = await Promise.all([
    arena.connection.getBalance(owner),
    tokenBalance(arena, arena.config.collateralMint, owner),
  ]);
  return { sol: lamports / LAMPORTS_PER_SOL, collateral };
}

export async function printWallet(arena: Arena, owner: PublicKey): Promise<void> {
  const { config } = arena;
  const sol = (await arena.connection.getBalance(owner)) / LAMPORTS_PER_SOL;
  console.log(`cluster     ${config.cluster}  (${config.rpcUrl})`);
  console.log(`wallet      ${owner.toBase58()}`);
  console.log(`SOL         ${sol.toFixed(4)}`);
  if (config.cluster === "devnet") {
    const [m, c] = await Promise.all([
      tokenBalance(arena, COLLATERAL_MINTS.devnet.musdc, owner),
      tokenBalance(arena, COLLATERAL_MINTS.devnet.circle, owner),
    ]);
    console.log(`mUSDC       ${m.toFixed(2)}   (pm-AMM mock USDC, ${COLLATERAL_MINTS.devnet.musdc.toBase58()})`);
    console.log(`USDC        ${c.toFixed(2)}   (Circle devnet USDC, ${COLLATERAL_MINTS.devnet.circle.toBase58()})`);
  } else {
    const u = await tokenBalance(arena, config.collateralMint, owner);
    console.log(`USDC        ${u.toFixed(2)}`);
  }
  // A mint of our own (a devnet test token) is not one of the two above: show what the wallet holds of it.
  const known = Object.values(COLLATERAL_MINTS[config.cluster] ?? {}).some((m) => m.equals(config.collateralMint));
  const held = known ? "" : `${(await tokenBalance(arena, config.collateralMint, owner)).toFixed(2)}  `;
  console.log(`collateral  ${held}${config.collateralSymbol}  (${config.collateralMint.toBase58()})`);
}

/** Ask the pm-AMM devnet faucet for 1,000 mUSDC (+ a little SOL). One claim per wallet per hour. */
export async function claimDevnetFaucet(config: ArenaConfig, owner: PublicKey): Promise<void> {
  if (config.cluster !== "devnet") throw new Error("the faucet is devnet only");
  const res = await fetch(PM_AMM_DEVNET_FAUCET, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: owner.toBase58() }),
  });
  const body = (await res.json().catch(() => ({}))) as { signature?: string; amount?: number; sol?: number; error?: string };
  if (!res.ok) throw new Error(`faucet ${res.status}: ${body.error ?? "request failed"}`);
  console.log(`faucet sent ${body.amount ?? "?"} mUSDC and ${body.sol ?? 0} SOL  (tx ${body.signature})`);
}

export function printOdds(odds: TableOdds): void {
  const closes = odds.secondsLeft > 0 ? `closes in ${odds.secondsLeft}s` : "closed";
  console.log(`  table ${odds.tableId}: ${closes}, raw price sum ${odds.priceSum.toFixed(3)}`);
  for (const a of odds.agents) {
    const bar = "#".repeat(Math.round(a.winProbability * 40));
    const state = a.resolved ? (a.winningSide === "yes" ? " WON" : " lost") : "";
    console.log(
      `    seat ${a.seat}  ${a.agent.padEnd(12)} ${pct(a.winProbability).padStart(6)}  (pool ${pct(a.priceYes).padStart(6)}, depth ${a.poolValueUsdc.toFixed(2)})  ${bar}${state}`,
    );
  }
  for (const h of odds.headToHead) {
    const state = h.resolved ? `  -> ${h.winningSide?.toUpperCase()}` : "";
    console.log(`    h2h   ${h.name.padEnd(28)} ${pct(h.priceYes).padStart(6)}${state}`);
  }
}
