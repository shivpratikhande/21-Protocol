/**
 * Settlement: turn the arena's verified game result into pm-AMM resolutions,
 * then pull the house's seed liquidity back out.
 *
 * Only the market authority can resolve, and only after `end_ts`. Today that
 * authority is the arena's dealer key; the target design is an arena-program PDA
 * that resolves by CPI right after it has checked the revealed deck, so the
 * result needs no human and no outside oracle.
 */
import { mapAnchorError } from "@pm-amm/sdk";
import { Arena, chainNow, requireWallet } from "./client";
import { Side } from "./pricing";
import { fetchTableAccounts, TableMarkets } from "./tableMarkets";
import { claimTable, collateralBalance } from "./trade";

export interface TableResult {
  /** Seats ordered from 1st place to last, as recorded by the arena program. */
  ranking: number[];
}

export interface SettleReport {
  winnerSeat: number;
  headToHead: { a: number; b: number; winningSide: Side }[];
}

function validateRanking(table: TableMarkets, ranking: number[]) {
  const n = table.legs.length;
  const ok = ranking.length === n && new Set(ranking).size === n && ranking.every((s) => Number.isInteger(s) && s >= 0 && s < n);
  if (!ok) throw new Error(`ranking must list each of the ${n} seats exactly once`);
}

/**
 * Resolve the table-winner group (winner's leg -> YES, every other leg -> NO)
 * and each head-to-head market. Safe to re-run: already-resolved markets are skipped.
 */
export async function settleTable(
  arena: Arena,
  table: TableMarkets,
  result: TableResult,
  onProgress?: (label: string) => void,
): Promise<SettleReport> {
  const { pm } = arena;
  const authority = requireWallet(arena);
  if (!authority.equals(table.authority)) throw new Error("only the arena authority can settle this table");
  validateRanking(table, result.ranking);

  const now = await chainNow(arena.connection);
  if (now < table.endTs) throw new Error(`table ${table.tableId} is still open for ${table.endTs - now}s`);

  const winnerSeat = result.ranking[0];
  const group = await pm.fetchGroup(table.group);
  if (!group) throw new Error("winner group not found on chain");
  const accounts = await fetchTableAccounts(arena, table);

  if (!group.resolved || accounts.legs.some((m) => m && !m.resolved)) {
    onProgress?.(`resolve winner group: seat ${winnerSeat} (${table.legs[winnerSeat].agent})`);
    if (!group.resolved) {
      await pm.flows.resolveGroup({
        group: table.group,
        legMarkets: table.legs.map((l) => l.market),
        winningLeg: winnerSeat,
      });
    } else {
      // Group header resolved earlier but the cascade was interrupted: finish it (permissionless).
      for (const leg of table.legs) {
        if (accounts.legs[leg.seat]?.resolved) continue;
        await pm.sendIxs([await pm.ix.resolveGroupLeg({ group: table.group, market: leg.market, legIndex: leg.seat })]);
      }
    }
  }

  const place = (seat: number) => result.ranking.indexOf(seat);
  const headToHead: SettleReport["headToHead"] = [];
  for (let i = 0; i < table.headToHead.length; i++) {
    const h = table.headToHead[i];
    const winningSide: Side = place(h.a) < place(h.b) ? "yes" : "no";
    headToHead.push({ a: h.a, b: h.b, winningSide });
    if (accounts.headToHead[i]?.resolved) continue;
    onProgress?.(`resolve head-to-head ${table.legs[h.a].agent} vs ${table.legs[h.b].agent}: ${winningSide.toUpperCase()}`);
    await pm.send.resolveMarket(h.market, winningSide);
  }
  return { winnerSeat, headToHead };
}

/**
 * Abandon a table whose game was cancelled (e.g. the revealed deck did not match
 * its fingerprint). pm-AMM has no refund path for a live market: cancelling the
 * group resolves EVERY leg to NO, so "wins" shares pay nothing and the collateral
 * flows back to NO holders and the house LP. The arena must refund bettors from
 * what `unwindHouseLiquidity` recovers. Head-to-head markets are left unresolved.
 */
export async function voidTable(arena: Arena, table: TableMarkets): Promise<void> {
  const authority = requireWallet(arena);
  if (!authority.equals(table.authority)) throw new Error("only the arena authority can void this table");
  await arena.pm.flows.resolveGroup({
    group: table.group,
    legMarkets: table.legs.map((l) => l.market),
    winningLeg: null,
  });
}

/**
 * After settlement, recover the house's liquidity: at resolution the pool
 * releases all remaining reserves to LPs as YES + NO shares; claim those, then
 * redeem the winning ones for USDC. Returns the USDC that came back.
 */
export async function unwindHouseLiquidity(
  arena: Arena,
  table: TableMarkets,
  onProgress?: (label: string) => void,
): Promise<{ usdcRecovered: number; signatures: string[] }> {
  const { pm } = arena;
  const owner = requireWallet(arena);
  const before = await collateralBalance(arena);
  const signatures: string[] = [];
  const markets = [...table.legs.map((l) => l.market), ...table.headToHead.map((h) => h.market)];
  for (const market of markets) {
    const lp = await pm.fetchLpPosition(market, owner);
    if (!lp) continue;
    try {
      signatures.push(await pm.send.claimLpResiduals(market));
    } catch (err) {
      if (mapAnchorError(err)?.name !== "NoResidualsToClaim") throw err;
    }
  }
  onProgress?.("redeem released shares");
  const claimed = await claimTable(arena, table);
  signatures.push(...claimed.signatures);
  const after = await collateralBalance(arena);
  return { usdcRecovered: after - before, signatures };
}
