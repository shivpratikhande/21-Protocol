/**
 * One arena table = one set of pm-AMM markets.
 *
 *   "Who wins the table?"        -> a pm-AMM GROUP market: one binary YES/NO leg per
 *                                   agent, all seeded at 1/N, resolved together.
 *   "Will A finish above B?"     -> a standalone pm-AMM binary market per pair.
 *
 * The arena authority (dealer service today, an arena-program PDA later) creates
 * the markets, seeds their liquidity, and is the only key that can resolve them.
 * As the market creator it also receives 50% of the 2% swap fee: that is the
 * platform's "small fee on each bet".
 */
import { ComputeBudgetProgram, PublicKey } from "@solana/web3.js";
import { CU, decodeName, MarketAccount } from "@pm-amm/sdk";
import { Arena, chainNow, requireWallet } from "./client";
import { USDC_UNIT } from "./config";
import { arenaMarketId, headToHeadIndex } from "./ids";

/** On-chain rule: `end_ts > now + 300` when a market is initialised. */
export const MIN_MARKET_SECS = 300;
/** Slack for the create transactions to land before the 300 s rule bites. */
export const CREATE_MARGIN_SECS = 20;
export const MAX_AGENT_NAME_BYTES = 20;
export const MAX_TABLE_ID_BYTES = 12;

export interface TableSpec {
  /** Arena table id (short: it is embedded in the on-chain market names). */
  tableId: string | number;
  /** Agent names in seat order. 2..32; Agent Arena uses 4. */
  agents: string[];
  /**
   * Unix seconds at which betting closes on-chain (pm-AMM stops swaps at `end_ts`).
   * Schedule it for the moment the FINAL hand is dealt, so nobody can trade on
   * cards that are already visible. Must be more than 300 s in the future.
   */
  endTs: number;
  /** USDC the house seeds into each agent's "wins the table" leg. */
  liquidityPerLegUsdc: number;
  /** Seat pairs [a, b] that get an "a finishes above b" market. */
  headToHead?: [number, number][];
  /** USDC seeded into each head-to-head market (default: liquidityPerLegUsdc). */
  headToHeadLiquidityUsdc?: number;
}

export interface TableLeg {
  seat: number;
  agent: string;
  marketId: number;
  /** Binary pm-AMM market: YES = this agent wins the table. */
  market: PublicKey;
}

export interface HeadToHeadMarket {
  /** YES = seat `a` finishes above seat `b`. */
  a: number;
  b: number;
  marketId: number;
  market: PublicKey;
}

export interface TableMarkets {
  tableId: string;
  /** Arena authority: creator, fee recipient and resolver of every market below. */
  authority: PublicKey;
  endTs: number;
  groupId: number;
  /** pm-AMM GroupMarket wrapping the legs. */
  group: PublicKey;
  legs: TableLeg[];
  headToHead: HeadToHeadMarket[];
}

const bytes = (s: string) => new TextEncoder().encode(s).length;

export const groupName = (tableId: string) => `Arena T#${tableId} winner`;
/** Wallets show the outcome token as "YES - <name>" cut to 32 bytes, so the agent goes first. */
export const legName = (agent: string, tableId: string) => `${agent} wins T#${tableId}`;
export const headToHeadName = (a: string, b: string, tableId: string) => `${a} beats ${b} T#${tableId}`;

function parseLegName(name: string): string {
  const i = name.lastIndexOf(" wins T#");
  return i > 0 ? name.slice(0, i) : name;
}

function validateSpec(spec: TableSpec): string {
  const tableId = String(spec.tableId);
  if (!tableId || bytes(tableId) > MAX_TABLE_ID_BYTES) {
    throw new Error(`tableId must be 1..${MAX_TABLE_ID_BYTES} bytes`);
  }
  if (spec.agents.length < 2 || spec.agents.length > 32) throw new Error("a table needs 2..32 agents");
  if (new Set(spec.agents).size !== spec.agents.length) throw new Error("agent names must be unique");
  for (const a of spec.agents) {
    if (!a || bytes(a) > MAX_AGENT_NAME_BYTES) throw new Error(`agent name "${a}" must be 1..${MAX_AGENT_NAME_BYTES} bytes`);
  }
  // Group legs must be seeded at 10_000/N bps and pm-AMM floors a price at 1%.
  if (Math.floor(10_000 / spec.agents.length) < 100) throw new Error("too many agents for a 1% price floor");
  if (!(spec.liquidityPerLegUsdc > 0)) throw new Error("liquidityPerLegUsdc must be > 0");
  for (const [a, b] of spec.headToHead ?? []) {
    const ok = Number.isInteger(a) && Number.isInteger(b) && a !== b && a >= 0 && b >= 0 && a < spec.agents.length && b < spec.agents.length;
    if (!ok) throw new Error(`invalid head-to-head pair [${a}, ${b}]`);
  }
  return tableId;
}

/** Pure address derivation: no RPC. Works for any reader that knows the authority + table id. */
export function deriveTableMarkets(
  arena: Arena,
  authority: PublicKey,
  tableId: string | number,
  agents: string[],
  endTs: number,
  headToHead: [number, number][] = [],
): TableMarkets {
  const id = String(tableId);
  const groupId = arenaMarketId(authority, id, "winner-group");
  return {
    tableId: id,
    authority,
    endTs,
    groupId,
    group: arena.pm.groupPda(groupId),
    legs: agents.map((agent, seat) => {
      const marketId = arenaMarketId(authority, id, "winner-leg", seat);
      return { seat, agent, marketId, market: arena.pm.marketPda(marketId) };
    }),
    headToHead: headToHead.map(([a, b]) => {
      const marketId = arenaMarketId(authority, id, "head-to-head", headToHeadIndex(a, b));
      return { a, b, marketId, market: arena.pm.marketPda(marketId) };
    }),
  };
}

/**
 * Read many market accounts in ONE RPC call (null where an account is missing
 * or is not a pm-AMM market). A table refresh is one request, not one per leg.
 */
export async function fetchMarkets(arena: Arena, markets: PublicKey[]): Promise<(MarketAccount | null)[]> {
  const out: (MarketAccount | null)[] = [];
  for (let i = 0; i < markets.length; i += 100) {
    const infos = await arena.connection.getMultipleAccountsInfo(markets.slice(i, i + 100));
    for (const info of infos) {
      if (!info || !info.owner.equals(arena.pm.programId)) {
        out.push(null);
        continue;
      }
      try {
        out.push(arena.pm.program.coder.accounts.decode("market", info.data) as MarketAccount);
      } catch {
        out.push(null);
      }
    }
  }
  return out;
}

const toRaw = (usdc: number) => BigInt(Math.round(usdc * USDC_UNIT));
const heavy = () => ComputeBudgetProgram.setComputeUnitLimit({ units: CU.HEAVY });

/**
 * Create (or finish creating) every betting market of a table. Idempotent: ids
 * are deterministic and each market is created atomically (init + seed liquidity
 * + attach in one transaction), so re-running after a failure only sends what is
 * still missing.
 */
export async function createTableMarkets(
  arena: Arena,
  spec: TableSpec,
  onProgress?: (label: string) => void,
): Promise<TableMarkets> {
  const { pm } = arena;
  const authority = requireWallet(arena);
  const tableId = validateSpec(spec);
  const table = deriveTableMarkets(arena, authority, tableId, spec.agents, spec.endTs, spec.headToHead);
  const tick = (label: string) => onProgress?.(label);

  const existingGroup = await pm.fetchGroup(table.group);
  if (existingGroup) {
    if (!existingGroup.authority.equals(authority)) throw new Error(`group id for table ${tableId} is owned by another authority`);
    if (existingGroup.legCount !== spec.agents.length) throw new Error(`table ${tableId} already exists with ${existingGroup.legCount} legs`);
    table.endTs = existingGroup.endTs.toNumber(); // legs must share the group's expiry
  }

  const now = await chainNow(arena.connection);
  if (table.endTs <= now + MIN_MARKET_SECS + CREATE_MARGIN_SECS) {
    throw new Error(
      `endTs must be more than ${MIN_MARKET_SECS + CREATE_MARGIN_SECS}s away (pm-AMM minimum market life is ${MIN_MARKET_SECS}s); got ${table.endTs - now}s`,
    );
  }

  if (!existingGroup) {
    tick(`create group "${groupName(tableId)}"`);
    await pm.sendIxs([
      ComputeBudgetProgram.setComputeUnitLimit({ units: CU.DEFAULT }),
      await pm.ix.initializeGroupMarket({
        authority,
        groupId: table.groupId,
        endTs: table.endTs,
        name: groupName(tableId),
        legCount: spec.agents.length,
      }),
    ]);
  }

  // Every leg opens at 1/N: before a card is dealt, all agents are equal.
  const legBps = Math.floor(10_000 / spec.agents.length);
  const legSeed = toRaw(spec.liquidityPerLegUsdc);
  const h2hSeed = toRaw(spec.headToHeadLiquidityUsdc ?? spec.liquidityPerLegUsdc);

  const existing = await fetchMarkets(arena, [...table.legs.map((l) => l.market), ...table.headToHead.map((h) => h.market)]);
  const jobs: Promise<unknown>[] = [];

  table.legs.forEach((leg, i) => {
    if (existing[i]) return;
    jobs.push(
      (async () => {
        tick(`create leg ${leg.seat}: "${legName(leg.agent, tableId)}"`);
        await pm.sendIxs([
          heavy(),
          await pm.ix.initializeMarket({
            authority,
            marketId: leg.marketId,
            endTs: table.endTs,
            name: legName(leg.agent, tableId),
            initialPriceBps: legBps,
          }),
          await pm.ix.depositLiquidity({ signer: authority, market: leg.market, amount: legSeed }),
          await pm.ix.attachLegToGroup({ authority, group: table.group, market: leg.market, legIndex: leg.seat }),
        ]);
      })(),
    );
  });

  table.headToHead.forEach((h2h, i) => {
    if (existing[table.legs.length + i]) return;
    jobs.push(
      (async () => {
        const name = headToHeadName(spec.agents[h2h.a], spec.agents[h2h.b], tableId);
        tick(`create head-to-head: "${name}"`);
        await pm.sendIxs([
          heavy(),
          await pm.ix.initializeMarket({
            authority,
            marketId: h2h.marketId,
            endTs: table.endTs,
            name,
            initialPriceBps: 5000, // identical cards for both agents: a coin flip until they play
          }),
          await pm.ix.depositLiquidity({ signer: authority, market: h2h.market, amount: h2hSeed }),
        ]);
      })(),
    );
  });

  const results = await Promise.allSettled(jobs);
  const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed.length) {
    throw new Error(
      `${failed.length} of ${jobs.length} market transactions failed (re-run to finish; creation is idempotent): ${String(failed[0].reason?.message ?? failed[0].reason)}`,
    );
  }
  return table;
}

/**
 * Rebuild a table's markets from chain, given only the arena authority and the
 * table id. Returns null if the table has no winner market yet.
 */
export async function fetchTableMarkets(
  arena: Arena,
  authority: PublicKey,
  tableId: string | number,
): Promise<TableMarkets | null> {
  const { pm } = arena;
  const id = String(tableId);
  const groupId = arenaMarketId(authority, id, "winner-group");
  const group = pm.groupPda(groupId);
  const g = await pm.fetchGroup(group);
  if (!g || !g.authority.equals(authority)) return null;

  // Legs and every possible head-to-head pair, probed in one RPC call.
  const n = g.legCount;
  const pairs: [number, number][] = [];
  for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) if (a !== b) pairs.push([a, b]);
  const table = deriveTableMarkets(arena, authority, id, Array.from({ length: n }, (_, seat) => `Seat ${seat}`), g.endTs.toNumber(), pairs);
  const accounts = await fetchMarkets(arena, [...table.legs.map((l) => l.market), ...table.headToHead.map((h) => h.market)]);
  table.legs.forEach((leg, seat) => {
    const m = accounts[seat];
    if (m) leg.agent = parseLegName(decodeName(m.name));
  });
  // A pair market counts only if it exists and was created by this authority.
  table.headToHead = table.headToHead.filter((_, i) => accounts[n + i]?.authority.equals(authority));
  return table;
}

/** Every market account of the table (legs first, then head-to-heads), fetched in parallel. */
export async function fetchTableAccounts(
  arena: Arena,
  table: TableMarkets,
): Promise<{ legs: (MarketAccount | null)[]; headToHead: (MarketAccount | null)[] }> {
  const all = await fetchMarkets(arena, [...table.legs.map((l) => l.market), ...table.headToHead.map((h) => h.market)]);
  return { legs: all.slice(0, table.legs.length), headToHead: all.slice(table.legs.length) };
}
