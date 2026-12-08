/**
 * Bet ledger: a Postgres index of every bet, cash-out and claim on our pm-AMM
 * markets, built by READING THE CHAIN, never from what a client reports.
 *
 * For each market of a table we walk its transaction history, pick out the
 * pm-AMM `swap` and `claim_winnings` instructions, and take the amounts from the
 * instruction arguments and the transaction's own token-balance changes. The
 * ledger is therefore a cache of on-chain truth: it can be dropped and rebuilt,
 * it includes bets placed through any front end, and the traction numbers it
 * reports (users, trades, volume, fees) can be checked against the explorer.
 *
 * Node only (uses `pg`). Everything lives in its own Postgres schema,
 * `arena_markets`, so it cannot collide with another app's tables.
 */
import type { BorshInstructionCoder } from "@anchor-lang/core";
import { decodeName, SWAP_FEE_BPS } from "@pm-amm/sdk";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ParsedTransactionWithMeta, PublicKey } from "@solana/web3.js";
import { Pool } from "pg";
import { Arena } from "./client";
import { USDC_UNIT } from "./config";
import { arenaMarketId } from "./ids";
import { escrowTransfers, memosOf } from "./seats";
import { fetchTableAccounts, fetchTableMarkets, TableMarkets } from "./tableMarkets";

export interface Ledger {
  pool: Pool;
}

export function openLedger(databaseUrl: string | undefined = process.env.DATABASE_URL): Ledger {
  if (!databaseUrl) throw new Error("DATABASE_URL is not set (add it to markets/.env)");
  // Keep full certificate verification, stated explicitly (pg warns about the looser spellings).
  const connectionString = databaseUrl.replace(/sslmode=(prefer|require|verify-ca)\b/, "sslmode=verify-full");
  return { pool: new Pool({ connectionString, max: 4 }) };
}

export const closeLedger = (ledger: Ledger) => ledger.pool.end();

export const LEDGER_SCHEMA = "arena_markets";

const SCHEMA_SQL = `
create schema if not exists ${LEDGER_SCHEMA};

create table if not exists ${LEDGER_SCHEMA}.tables (
  cluster         text        not null,
  authority       text        not null,
  table_id        text        not null,
  collateral_mint text        not null,
  group_address   text        not null,
  end_ts          timestamptz not null,
  winner_seat     integer,
  first_seen_at   timestamptz not null default now(),
  primary key (cluster, authority, table_id)
);

create table if not exists ${LEDGER_SCHEMA}.markets (
  cluster         text    not null,
  market          text    not null,
  authority       text    not null,
  table_id        text    not null,
  collateral_mint text    not null,
  kind            text    not null check (kind in ('winner', 'head-to-head')),
  seat            integer not null,
  seat_b          integer,
  label           text    not null,
  resolved        boolean not null default false,
  winning_side    text,
  last_signature  text,
  primary key (cluster, market)
);
create index if not exists markets_table_idx on ${LEDGER_SCHEMA}.markets (cluster, authority, table_id);

create table if not exists ${LEDGER_SCHEMA}.trades (
  cluster         text    not null,
  signature       text    not null,
  ix_index        integer not null,
  market          text    not null,
  wallet          text    not null,
  action          text    not null check (action in ('bet', 'cash_out', 'convert', 'claim')),
  side            text,
  usdc_raw        bigint  not null,
  shares_raw      bigint  not null,
  fee_raw         bigint  not null,
  creator_fee_raw bigint  not null,
  is_house        boolean not null default false,
  slot            bigint  not null,
  block_time      timestamptz,
  primary key (cluster, signature, ix_index)
);
create index if not exists trades_market_idx on ${LEDGER_SCHEMA}.trades (cluster, market);
create index if not exists trades_wallet_idx on ${LEDGER_SCHEMA}.trades (cluster, wallet);
alter table ${LEDGER_SCHEMA}.trades add column if not exists platform_fee_raw bigint not null default 0;

comment on column ${LEDGER_SCHEMA}.trades.usdc_raw is
  'USDC that crossed the pool, 6 decimals: the stake for a bet, the gross proceeds for a cash-out, the payout for a claim';
comment on column ${LEDGER_SCHEMA}.trades.shares_raw is
  'Outcome shares received (bet, convert) or sold (cash_out); 0 for a claim';
comment on column ${LEDGER_SCHEMA}.trades.fee_raw is
  'pm-AMM 2% fee on the USDC leg; creator_fee_raw is the half paid to the arena';
create table if not exists ${LEDGER_SCHEMA}.seat_flows (
  cluster         text    not null,
  signature       text    not null,
  ix_index        integer not null,
  escrow          text    not null,
  collateral_mint text    not null,
  table_id        text    not null,
  kind            text    not null check (kind in ('seat', 'prize', 'platform', 'refund')),
  wallet          text    not null,
  agent_id        text,
  amount_raw      bigint  not null,
  slot            bigint  not null,
  block_time      timestamptz,
  primary key (cluster, signature, ix_index)
);
create index if not exists seat_flows_table_idx on ${LEDGER_SCHEMA}.seat_flows (cluster, table_id);

create table if not exists ${LEDGER_SCHEMA}.escrows (
  cluster         text not null,
  escrow_account  text not null,
  last_signature  text,
  primary key (cluster, escrow_account)
);

comment on table ${LEDGER_SCHEMA}.seat_flows is
  'Seat fees through the escrow wallet, read from its transactions and their memos: seat = fee paid in by an agent owner, prize = paid to an owner, platform = the arena share paid to the treasury, refund = fee sent back';
comment on column ${LEDGER_SCHEMA}.trades.platform_fee_raw is
  'Arena platform fee paid to the treasury in the same transaction as a bet; not part of usdc_raw';
`;

/** Create the schema and tables if they do not exist. Safe to run repeatedly. */
export async function migrateLedger(ledger: Ledger): Promise<void> {
  await ledger.pool.query(SCHEMA_SQL);
}

// --- reading a transaction ----------------------------------------------------

type LedgerAction = "bet" | "cash_out" | "convert" | "claim";

export interface LedgerRow {
  signature: string;
  ixIndex: number;
  market: string;
  wallet: string;
  action: LedgerAction;
  side: "yes" | "no" | null;
  usdcRaw: bigint;
  sharesRaw: bigint;
  feeRaw: bigint;
  creatorFeeRaw: bigint;
  /** Arena platform fee sent to the treasury alongside a bet. */
  platformFeeRaw: bigint;
  slot: number;
  blockTime: number | null;
}

/** Account positions in the pm-AMM instructions (from the program IDL). */
const SWAP = { signer: 0, market: 1, vault: 5, userYes: 7, userNo: 8 };
const CLAIM = { signer: 0, market: 1, userCollateral: 8 };

const feeOf = (amount: bigint) => (amount * BigInt(SWAP_FEE_BPS)) / 10_000n;

/** Change of a token account's balance across the transaction (0 if it never existed). */
function tokenDelta(tx: ParsedTransactionWithMeta, account: PublicKey): bigint {
  const index = tx.transaction.message.accountKeys.findIndex((k) => k.pubkey.equals(account));
  if (index < 0) return 0n;
  const at = (list: typeof pre) => BigInt(list?.find((b) => b.accountIndex === index)?.uiTokenAmount.amount ?? "0");
  const pre = tx.meta?.preTokenBalances;
  return at(tx.meta?.postTokenBalances) - at(pre);
}

/**
 * Collateral that `wallet` sent to the treasury with its own top-level token
 * transfers in this transaction: the platform fee the watch page adds to a bet.
 */
function paidToTreasury(tx: ParsedTransactionWithMeta, wallet: string, treasuryAccount: string): bigint {
  let total = 0n;
  for (const ix of tx.transaction.message.instructions) {
    if (!("parsed" in ix) || ix.program !== "spl-token") continue;
    const parsed = ix.parsed as { type?: string; info?: Record<string, unknown> };
    const info = parsed.info ?? {};
    if (info.destination !== treasuryAccount || info.authority !== wallet) continue;
    if (parsed.type === "transfer") total += BigInt(String(info.amount ?? "0"));
    else if (parsed.type === "transferChecked") total += BigInt(String((info.tokenAmount as { amount?: string })?.amount ?? "0"));
  }
  return total;
}

/**
 * Extract ledger rows from one confirmed transaction: every pm-AMM swap or
 * claim that touches one of `markets`. Looks at top-level and inner (CPI)
 * instructions, so bets routed through another program are counted too.
 *
 * With `treasury`, a transfer of collateral from the bettor to the treasury in
 * the same transaction is recorded as the platform fee of the first bet in it.
 */
export function parseLedgerRows(
  arena: Arena,
  signature: string,
  tx: ParsedTransactionWithMeta,
  markets: Set<string>,
  treasury?: PublicKey,
): LedgerRow[] {
  if (!tx.meta || tx.meta.err) return [];
  const rows: LedgerRow[] = [];
  const coder = arena.pm.program.coder.instruction as BorshInstructionCoder;

  const visit = (ix: unknown, ixIndex: number) => {
    const p = ix as { programId: PublicKey; accounts?: PublicKey[]; data?: string };
    if (!p.accounts || p.data === undefined || !p.programId.equals(arena.pm.programId)) return;
    const decoded = coder.decode(p.data, "base58");
    if (!decoded) return;
    const base = { signature, ixIndex, slot: tx.slot, blockTime: tx.blockTime ?? null, platformFeeRaw: 0n };

    if (decoded.name === "swap") {
      const market = p.accounts[SWAP.market].toBase58();
      if (!markets.has(market)) return;
      const args = decoded.data as { direction: Record<string, unknown>; amountIn: { toString(): string } };
      const direction = Object.keys(args.direction)[0];
      const amountIn = BigInt(args.amountIn.toString());
      const wallet = p.accounts[SWAP.signer].toBase58();
      const yesDelta = tokenDelta(tx, p.accounts[SWAP.userYes]);
      const noDelta = tokenDelta(tx, p.accounts[SWAP.userNo]);
      const abs = (v: bigint) => (v < 0n ? -v : v);

      if (direction === "usdcToYes" || direction === "usdcToNo") {
        const fee = feeOf(amountIn);
        rows.push({
          ...base, market, wallet, action: "bet",
          side: direction === "usdcToYes" ? "yes" : "no",
          usdcRaw: amountIn,
          sharesRaw: abs(direction === "usdcToYes" ? yesDelta : noDelta),
          feeRaw: fee,
          creatorFeeRaw: fee - fee / 2n,
        });
      } else if (direction === "yesToUsdc" || direction === "noToUsdc") {
        const gross = abs(tokenDelta(tx, p.accounts[SWAP.vault])); // the vault pays out user net + fee
        const fee = feeOf(gross);
        rows.push({
          ...base, market, wallet, action: "cash_out",
          side: direction === "yesToUsdc" ? "yes" : "no",
          usdcRaw: gross,
          sharesRaw: amountIn,
          feeRaw: fee,
          creatorFeeRaw: fee - fee / 2n,
        });
      } else {
        rows.push({
          ...base, market, wallet, action: "convert",
          side: direction === "noToYes" ? "yes" : "no",
          usdcRaw: 0n,
          sharesRaw: abs(direction === "noToYes" ? yesDelta : noDelta),
          feeRaw: 0n,
          creatorFeeRaw: 0n,
        });
      }
    } else if (decoded.name === "claimWinnings") {
      const market = p.accounts[CLAIM.market].toBase58();
      if (!markets.has(market)) return;
      const payout = tokenDelta(tx, p.accounts[CLAIM.userCollateral]);
      rows.push({
        ...base, market, wallet: p.accounts[CLAIM.signer].toBase58(), action: "claim", side: null,
        usdcRaw: payout > 0n ? payout : 0n,
        sharesRaw: 0n, feeRaw: 0n, creatorFeeRaw: 0n,
      });
    }
  };

  tx.transaction.message.instructions.forEach((ix, i) => visit(ix, i));
  for (const inner of tx.meta.innerInstructions ?? []) {
    inner.instructions.forEach((ix, j) => visit(ix, (inner.index + 1) * 1000 + j));
  }
  const bet = rows.find((r) => r.action === "bet");
  if (bet && treasury) {
    const account = getAssociatedTokenAddressSync(arena.config.collateralMint, treasury, true).toBase58();
    bet.platformFeeRaw = paidToTreasury(tx, bet.wallet, account);
  }
  return rows;
}

// --- syncing -----------------------------------------------------------------

export interface SyncReport {
  tableId: string;
  transactionsRead: number;
  rowsAdded: number;
}

/**
 * Bring the ledger up to date for one table: record the table and its markets
 * (taken from chain state), then index every transaction since the last sync.
 * Idempotent: rows are keyed by (signature, instruction index).
 */
export async function syncTable(ledger: Ledger, arena: Arena, table: TableMarkets, treasury?: PublicKey): Promise<SyncReport> {
  const { pool } = ledger;
  const { cluster } = arena.config;
  const authority = table.authority.toBase58();
  const [accounts, group] = await Promise.all([fetchTableAccounts(arena, table), arena.pm.fetchGroup(table.group)]);
  const firstLeg = accounts.legs.find((m) => m);
  if (!firstLeg || !group) throw new Error(`table ${table.tableId} is not on chain`);
  const collateral = firstLeg.collateralMint.toBase58();
  const winnerSeat = group.resolved && group.winningLeg !== 255 ? group.winningLeg : null;

  await pool.query(
    `insert into ${LEDGER_SCHEMA}.tables (cluster, authority, table_id, collateral_mint, group_address, end_ts, winner_seat)
     values ($1, $2, $3, $4, $5, to_timestamp($6), $7)
     on conflict (cluster, authority, table_id) do update set end_ts = excluded.end_ts, winner_seat = excluded.winner_seat`,
    [cluster, authority, table.tableId, collateral, table.group.toBase58(), table.endTs, winnerSeat],
  );

  const entries = [
    ...table.legs.map((l, i) => ({ market: l.market, kind: "winner", seat: l.seat, seatB: null as number | null, label: `${l.agent} wins`, account: accounts.legs[i] })),
    ...table.headToHead.map((h, i) => ({ market: h.market, kind: "head-to-head", seat: h.a, seatB: h.b as number | null, label: `${table.legs[h.a].agent} beats ${table.legs[h.b].agent}`, account: accounts.headToHead[i] })),
  ];
  const marketSet = new Set(entries.map((e) => e.market.toBase58()));
  const report: SyncReport = { tableId: table.tableId, transactionsRead: 0, rowsAdded: 0 };
  const seen = new Set<string>(); // a transaction can touch several of the table's markets

  for (const e of entries) {
    const market = e.market.toBase58();
    const side = e.account?.winningSide === 1 ? "yes" : e.account?.winningSide === 2 ? "no" : null;
    const { rows } = await pool.query(
      `insert into ${LEDGER_SCHEMA}.markets (cluster, market, authority, table_id, collateral_mint, kind, seat, seat_b, label, resolved, winning_side)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       on conflict (cluster, market) do update set resolved = excluded.resolved, winning_side = excluded.winning_side, label = excluded.label
       returning last_signature`,
      [cluster, market, authority, table.tableId, collateral, e.kind, e.seat, e.seatB, e.label, e.account?.resolved ?? false, side],
    );
    const cursor: string | undefined = rows[0]?.last_signature ?? undefined;

    // Newest first from the RPC; collect everything after the cursor, then index oldest first.
    const signatures: string[] = [];
    for (let before: string | undefined; ; ) {
      const page = await arena.connection.getSignaturesForAddress(e.market, { before, until: cursor, limit: 1000 }, "confirmed");
      for (const s of page) if (!s.err) signatures.push(s.signature);
      if (page.length < 1000) break;
      before = page[page.length - 1].signature;
    }
    if (!signatures.length) continue;

    for (const signature of signatures.reverse()) {
      if (seen.has(signature)) continue;
      seen.add(signature);
      const tx = await arena.connection.getParsedTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
      if (!tx) throw new Error(`transaction ${signature} not available from the RPC yet; re-run the sync`);
      report.transactionsRead++;
      for (const r of parseLedgerRows(arena, signature, tx, marketSet, treasury)) {
        const res = await pool.query(
          `insert into ${LEDGER_SCHEMA}.trades
             (cluster, signature, ix_index, market, wallet, action, side, usdc_raw, shares_raw, fee_raw, creator_fee_raw, platform_fee_raw, is_house, slot, block_time)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, to_timestamp($15))
           on conflict do nothing`,
          [cluster, r.signature, r.ixIndex, r.market, r.wallet, r.action, r.side, r.usdcRaw.toString(), r.sharesRaw.toString(),
           r.feeRaw.toString(), r.creatorFeeRaw.toString(), r.platformFeeRaw.toString(), r.wallet === authority, r.slot, r.blockTime],
        );
        report.rowsAdded += res.rowCount ?? 0;
      }
    }
    // Advance the cursor only after every transaction up to it has been stored.
    await pool.query(`update ${LEDGER_SCHEMA}.markets set last_signature = $3 where cluster = $1 and market = $2`, [
      cluster, market, signatures[signatures.length - 1],
    ]);
  }
  return report;
}

/**
 * Find every table this authority has created, straight from the program's
 * accounts (no database needed). Group names are "Arena T#<id> winner"; a name
 * only counts if the group's address matches the id derived from it.
 */
export async function discoverTables(arena: Arena, authority: PublicKey): Promise<TableMarkets[]> {
  const groups = await arena.pm.program.account.groupMarket.all([{ memcmp: { offset: 8, bytes: authority.toBase58() } }]);
  const tables: TableMarkets[] = [];
  for (const g of groups) {
    const match = /^Arena T#(.+) winner$/.exec(decodeName(g.account.name as number[]));
    if (!match) continue;
    const expected = arena.pm.groupPda(arenaMarketId(authority, match[1], "winner-group"));
    if (!expected.equals(g.publicKey)) continue;
    const table = await fetchTableMarkets(arena, authority, match[1]);
    if (table) tables.push(table);
  }
  return tables;
}

/** Sync every table of an authority. Returns one report per table. */
export async function syncAllTables(ledger: Ledger, arena: Arena, authority: PublicKey, treasury?: PublicKey): Promise<SyncReport[]> {
  const reports: SyncReport[] = [];
  for (const table of await discoverTables(arena, authority)) reports.push(await syncTable(ledger, arena, table, treasury));
  return reports;
}

// --- seat fees and prizes -----------------------------------------------------------

/**
 * Index the escrow wallet's history: seat fees in, prizes, the arena's share and
 * refunds out. Each escrow transaction names its table in a memo
 * (markets/src/seats.ts), so this needs nothing but the chain. Idempotent.
 */
export async function syncSeats(ledger: Ledger, arena: Arena, escrow: PublicKey, treasury?: PublicKey): Promise<{ transactionsRead: number; rowsAdded: number }> {
  const { pool } = ledger;
  const { cluster, collateralMint } = arena.config;
  const account = getAssociatedTokenAddressSync(collateralMint, escrow, true);
  const { rows } = await pool.query(
    `insert into ${LEDGER_SCHEMA}.escrows (cluster, escrow_account) values ($1, $2)
     on conflict (cluster, escrow_account) do update set cluster = excluded.cluster
     returning last_signature`,
    [cluster, account.toBase58()],
  );
  const cursor: string | undefined = rows[0]?.last_signature ?? undefined;
  const signatures: string[] = [];
  for (let before: string | undefined; ; ) {
    const page = await arena.connection.getSignaturesForAddress(account, { before, until: cursor, limit: 1000 }, "confirmed");
    for (const s of page) if (!s.err) signatures.push(s.signature);
    if (page.length < 1000) break;
    before = page[page.length - 1].signature;
  }
  const report = { transactionsRead: 0, rowsAdded: 0 };
  if (!signatures.length) return report;

  for (const signature of signatures.reverse()) {
    const tx = await arena.connection.getParsedTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
    if (!tx) throw new Error(`transaction ${signature} not available from the RPC yet; re-run the sync`);
    report.transactionsRead++;
    // One arena memo says what the transaction is; anything else that touched the escrow is not a seat flow.
    const tags = memosOf(tx).map((m) => /^arena-(seat|prize|refund):([^:]+)(?::(.+))?$/.exec(m)).filter((m) => m !== null);
    if (tags.length !== 1) continue;
    const [, tag, tableId, rest] = tags[0]!;
    const flows = escrowTransfers(tx, account.toBase58()).filter((f) => f.direction === (tag === "seat" ? "in" : "out"));
    for (const [i, f] of flows.entries()) {
      const kind = tag === "seat" ? "seat" : tag === "refund" ? "refund" : treasury && f.wallet === treasury.toBase58() ? "platform" : "prize";
      const res = await pool.query(
        `insert into ${LEDGER_SCHEMA}.seat_flows
           (cluster, signature, ix_index, escrow, collateral_mint, table_id, kind, wallet, agent_id, amount_raw, slot, block_time)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, to_timestamp($12))
         on conflict do nothing`,
        [cluster, signature, i, escrow.toBase58(), collateralMint.toBase58(), tableId, kind, f.wallet, tag === "seat" ? (rest ?? null) : null,
         f.amountRaw.toString(), tx.slot, tx.blockTime ?? null],
      );
      report.rowsAdded += res.rowCount ?? 0;
    }
  }
  await pool.query(`update ${LEDGER_SCHEMA}.escrows set last_signature = $3 where cluster = $1 and escrow_account = $2`, [
    cluster, account.toBase58(), signatures[signatures.length - 1],
  ]);
  return report;
}

export interface SeatMoney {
  tableId: string;
  /** Seat fees paid in, prizes paid to owners, the arena's share, and fees sent back. */
  seatFeesUsdc: number;
  prizesUsdc: number;
  platformUsdc: number;
  refundedUsdc: number;
  /** Still in escrow for this table: a table that is seating or playing, or money nobody has been paid yet. */
  heldUsdc: number;
}

/** Seat money per table, newest first. With `tableId`, that table only. */
export async function seatMoney(ledger: Ledger, cluster: string, tableId?: string): Promise<SeatMoney[]> {
  const { rows } = await ledger.pool.query(
    `select table_id,
            coalesce(sum(amount_raw) filter (where kind = 'seat'), 0)     as seat_raw,
            coalesce(sum(amount_raw) filter (where kind = 'prize'), 0)    as prize_raw,
            coalesce(sum(amount_raw) filter (where kind = 'platform'), 0) as platform_raw,
            coalesce(sum(amount_raw) filter (where kind = 'refund'), 0)   as refund_raw
       from ${LEDGER_SCHEMA}.seat_flows
      where cluster = $1 and ($2::text is null or table_id = $2)
      group by table_id
      order by max(slot) desc`,
    [cluster, tableId ?? null],
  );
  return rows.map((r) => {
    const n = (v: unknown) => Number(v) / USDC_UNIT;
    return {
      tableId: r.table_id,
      seatFeesUsdc: n(r.seat_raw),
      prizesUsdc: n(r.prize_raw),
      platformUsdc: n(r.platform_raw),
      refundedUsdc: n(r.refund_raw),
      heldUsdc: n(Number(r.seat_raw) - Number(r.prize_raw) - Number(r.platform_raw) - Number(r.refund_raw)),
    };
  });
}

// --- stats ---------------------------------------------------------------------

export interface Traction {
  cluster: string;
  collateralMint: string;
  /** Tables that saw at least one trade. */
  tables: number;
  /** Distinct wallets that bet, cashed out or converted (the house excluded). */
  users: number;
  /** Swaps on the pm-AMM (bets, cash-outs, conversions). */
  trades: number;
  volumeUsdc: number;
  /** Total pm-AMM fees generated, and the arena's half as market creator. */
  feesUsdc: number;
  arenaFeesUsdc: number;
  /** Arena platform fees collected by the treasury on bets. */
  platformFeesUsdc: number;
  paidOutUsdc: number;
}

/** Headline numbers per cluster and collateral: the bounty's traction metrics. */
export async function traction(ledger: Ledger, cluster?: string): Promise<Traction[]> {
  const { rows } = await ledger.pool.query(
    `select m.cluster, m.collateral_mint,
            count(distinct (m.authority, m.table_id)) filter (where t.action <> 'claim')       as tables,
            count(distinct t.wallet) filter (where t.action <> 'claim' and not t.is_house)     as users,
            count(*) filter (where t.action <> 'claim')                                        as trades,
            coalesce(sum(t.usdc_raw) filter (where t.action in ('bet', 'cash_out')), 0)        as volume_raw,
            coalesce(sum(t.fee_raw), 0)                                                        as fee_raw,
            coalesce(sum(t.creator_fee_raw), 0)                                                as creator_fee_raw,
            coalesce(sum(t.platform_fee_raw), 0)                                               as platform_fee_raw,
            coalesce(sum(t.usdc_raw) filter (where t.action = 'claim' and not t.is_house), 0)  as paid_raw
       from ${LEDGER_SCHEMA}.trades t
       join ${LEDGER_SCHEMA}.markets m using (cluster, market)
      where ($1::text is null or m.cluster = $1)
      group by m.cluster, m.collateral_mint
      order by volume_raw desc`,
    [cluster ?? null],
  );
  return rows.map((r) => ({
    cluster: r.cluster,
    collateralMint: r.collateral_mint,
    tables: Number(r.tables),
    users: Number(r.users),
    trades: Number(r.trades),
    volumeUsdc: Number(r.volume_raw) / USDC_UNIT,
    feesUsdc: Number(r.fee_raw) / USDC_UNIT,
    arenaFeesUsdc: Number(r.creator_fee_raw) / USDC_UNIT,
    platformFeesUsdc: Number(r.platform_fee_raw) / USDC_UNIT,
    paidOutUsdc: Number(r.paid_raw) / USDC_UNIT,
  }));
}

export interface MarketActivity {
  market: string;
  label: string;
  kind: string;
  bettors: number;
  trades: number;
  volumeUsdc: number;
  resolved: boolean;
  winningSide: string | null;
}

/** Per-market activity for one table (for the watch page and post-game summaries). */
export async function tableActivity(ledger: Ledger, cluster: string, authority: PublicKey, tableId: string | number): Promise<MarketActivity[]> {
  const { rows } = await ledger.pool.query(
    `select m.market, m.label, m.kind, m.resolved, m.winning_side,
            count(distinct t.wallet) filter (where t.action <> 'claim' and not t.is_house) as bettors,
            count(t.*) filter (where t.action <> 'claim')                                  as trades,
            coalesce(sum(t.usdc_raw) filter (where t.action in ('bet', 'cash_out')), 0)    as volume_raw
       from ${LEDGER_SCHEMA}.markets m
       left join ${LEDGER_SCHEMA}.trades t using (cluster, market)
      where m.cluster = $1 and m.authority = $2 and m.table_id = $3
      group by m.market, m.label, m.kind, m.resolved, m.winning_side, m.seat, m.seat_b
      order by m.kind desc, m.seat, m.seat_b`,
    [cluster, authority.toBase58(), String(tableId)],
  );
  return rows.map((r) => ({
    market: r.market,
    label: r.label,
    kind: r.kind,
    bettors: Number(r.bettors),
    trades: Number(r.trades),
    volumeUsdc: Number(r.volume_raw) / USDC_UNIT,
    resolved: r.resolved,
    winningSide: r.winning_side,
  }));
}
