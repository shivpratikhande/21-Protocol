/**
 * Agent Arena markets CLI: every step of a table's betting lifecycle on the pm-AMM.
 *
 *   npm run arena -- wallet
 *   npm run arena -- faucet
 *   npm run arena -- mint-test-usdc [--amount 1000] [--mint <existing test mint>]
 *   npm run arena -- create   --table 42 --agents Alpha,Beta,Gamma,Delta --minutes 6 --liquidity 25 [--h2h 0:1,2:3]
 *   npm run arena -- odds     --table 42 [--authority <pubkey>] [--watch]
 *   npm run arena -- bet      --table 42 --seat 0 --usdc 5 [--no] [--authority <pubkey>]
 *   npm run arena -- bet      --table 42 --h2h 0:1 --usdc 5 [--no]
 *   npm run arena -- sell     --table 42 --seat 0 [--shares 3.5] [--no]
 *   npm run arena -- positions --table 42
 *   npm run arena -- settle   --table 42 --ranking 0,2,3,1
 *   npm run arena -- claim    --table 42
 *   npm run arena -- unwind   --table 42
 *   npm run arena -- ledger-migrate
 *   npm run arena -- ledger-sync  [--table 42] [--authority <pubkey>]   (no --table: every table of the authority)
 *   npm run arena -- ledger-stats [--table 42]
 *
 * The wallet is ARENA_KEYPAIR (default <repo>/.keys/devnet-wallet.json). A table's
 * markets are found from (--authority, --table) alone; --authority defaults to the wallet.
 */
import { createMint, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import {
  Arena,
  betOnAgent,
  cashOut,
  chainNow,
  claimTable,
  createTableMarkets,
  explorerAccount,
  explorerTx,
  fetchTableMarkets,
  getPositions,
  getTableOdds,
  loadConfig,
  placeBet,
  settleTable,
  TableMarkets,
  unwindHouseLiquidity,
  USDC_UNIT,
  watchTableOdds,
} from "../src";
import { closeLedger, migrateLedger, openLedger, syncAllTables, syncTable, tableActivity, traction } from "../src/ledger";
import { arenaFromKeypair, defaultKeypairPath, loadKeypair } from "../src/node";
import { claimDevnetFaucet, loadDotEnv, need, parseArgs, pct, printOdds, printWallet, usd } from "./lib";

const pair = (s: string): [number, number] => {
  const [a, b] = s.split(":").map(Number);
  return [a, b];
};

async function loadTable(arena: Arena, args: Record<string, string>): Promise<TableMarkets> {
  const authority = args.authority ? new PublicKey(args.authority) : arena.wallet!;
  const table = await fetchTableMarkets(arena, authority, need(args, "table"));
  if (!table) throw new Error(`no markets found for table ${args.table} under authority ${authority.toBase58()}`);
  return table;
}

function marketOf(table: TableMarkets, args: Record<string, string>): PublicKey {
  if (args.h2h) {
    const [a, b] = pair(args.h2h);
    const h = table.headToHead.find((x) => x.a === a && x.b === b);
    if (!h) throw new Error(`no head-to-head market ${args.h2h} at this table`);
    return h.market;
  }
  const leg = table.legs[Number(need(args, "seat"))];
  if (!leg) throw new Error(`no seat ${args.seat} at this table`);
  return leg.market;
}

async function main() {
  const { cmd, args } = parseArgs(process.argv.slice(2));
  loadDotEnv();
  const config = loadConfig();
  const keypair = loadKeypair(defaultKeypairPath(config.cluster));
  const arena = arenaFromKeypair(keypair, config);
  const tx = (sig: string) => explorerTx(sig, config.cluster);

  switch (cmd) {
    case "wallet":
      await printWallet(arena, keypair.publicKey);
      break;

    case "faucet":
      await claimDevnetFaucet(config, keypair.publicKey);
      await printWallet(arena, keypair.publicKey);
      break;

    case "mint-test-usdc": {
      // A pm-AMM market accepts any SPL mint as collateral, so on devnet we can test
      // with a 6-decimal token of our own instead of waiting on a USDC faucet.
      if (config.cluster !== "devnet") throw new Error("test collateral is devnet only");
      const amount = Number(args.amount ?? 1000);
      const mint = args.mint
        ? new PublicKey(args.mint)
        : await createMint(arena.connection, keypair, keypair.publicKey, null, 6);
      const ata = await getOrCreateAssociatedTokenAccount(arena.connection, keypair, mint, keypair.publicKey);
      await mintTo(arena.connection, keypair, mint, ata.address, keypair, Math.round(amount * USDC_UNIT));
      console.log(`minted ${amount} test USDC`);
      console.log(`test collateral mint: ${mint.toBase58()}`);
      console.log(`use it with:  ARENA_COLLATERAL=${mint.toBase58()} npm run e2e`);
      break;
    }

    case "create": {
      const minutes = Number(args.minutes ?? 6);
      const endTs = (await chainNow(arena.connection)) + Math.round(minutes * 60);
      const table = await createTableMarkets(
        arena,
        {
          tableId: need(args, "table"),
          agents: need(args, "agents").split(","),
          endTs,
          liquidityPerLegUsdc: Number(args.liquidity ?? 25),
          headToHead: args.h2h ? args.h2h.split(",").map(pair) : [],
          headToHeadLiquidityUsdc: args["h2h-liquidity"] ? Number(args["h2h-liquidity"]) : undefined,
        },
        (label) => console.log(`  ${label}`),
      );
      console.log(`table ${table.tableId} is live. Betting closes at ${new Date(table.endTs * 1000).toISOString()}`);
      console.log(`  group  ${explorerAccount(table.group, config.cluster)}`);
      for (const l of table.legs) console.log(`  seat ${l.seat} ${l.agent.padEnd(12)} ${l.market.toBase58()}`);
      for (const h of table.headToHead) console.log(`  h2h ${h.a}>${h.b}        ${h.market.toBase58()}`);
      printOdds(await getTableOdds(arena, table));
      break;
    }

    case "odds": {
      const table = await loadTable(arena, args);
      if (args.watch) {
        console.log("watching (ctrl-c to stop)");
        watchTableOdds(arena, table, (o) => printOdds(o), (e) => console.error(e));
        await new Promise(() => {});
      }
      printOdds(await getTableOdds(arena, table));
      break;
    }

    case "bet": {
      const table = await loadTable(arena, args);
      const usdc = Number(need(args, "usdc"));
      const side = args.no ? "no" : "yes";
      const { signature, quote } =
        args.h2h || side === "no"
          ? await placeBet(arena, { market: marketOf(table, args), side, usdc })
          : await betOnAgent(arena, table, Number(need(args, "seat")), usdc);
      console.log(
        `bought ${usd(quote.sharesOut)} ${side.toUpperCase()} shares for ${usd(quote.amountIn)} (fee ${usd(quote.fee)}, avg ${quote.avgPrice.toFixed(3)}); price ${pct(quote.priceBefore)} -> ${pct(quote.priceAfter)}; pays ${usd(quote.payoutIfWin)} if right`,
      );
      console.log(tx(signature));
      break;
    }

    case "sell": {
      const table = await loadTable(arena, args);
      const { signature, quote } = await cashOut(arena, {
        market: marketOf(table, args),
        side: args.no ? "no" : "yes",
        shares: args.shares ? Math.round(Number(args.shares) * USDC_UNIT) : undefined,
      });
      console.log(`sold ${usd(quote.sharesIn)} shares for ${usd(quote.usdcOut)} (fee ${usd(quote.fee)})`);
      console.log(tx(signature));
      break;
    }

    case "positions": {
      const table = await loadTable(arena, args);
      const positions = await getPositions(arena, table);
      if (!positions.length) console.log("no positions");
      for (const p of positions) console.log(`  ${p.label.padEnd(28)} YES ${usd(p.yes).padStart(8)}  NO ${usd(p.no).padStart(8)}`);
      break;
    }

    case "settle": {
      const table = await loadTable(arena, args);
      const ranking = need(args, "ranking").split(",").map(Number);
      const report = await settleTable(arena, table, { ranking }, (label) => console.log(`  ${label}`));
      console.log(`settled: ${table.legs[report.winnerSeat].agent} wins table ${table.tableId}`);
      printOdds(await getTableOdds(arena, table));
      break;
    }

    case "claim": {
      const table = await loadTable(arena, args);
      const r = await claimTable(arena, table);
      console.log(`claimed ${r.claimedMarkets} market(s): +${r.usdcReceived.toFixed(2)} ${config.collateralSymbol}`);
      r.signatures.forEach((s) => console.log(tx(s)));
      break;
    }

    case "unwind": {
      const table = await loadTable(arena, args);
      const r = await unwindHouseLiquidity(arena, table, (label) => console.log(`  ${label}`));
      console.log(`house liquidity recovered: +${r.usdcRecovered.toFixed(2)} ${config.collateralSymbol}`);
      break;
    }

    case "ledger-migrate": {
      const ledger = openLedger();
      await migrateLedger(ledger);
      await closeLedger(ledger);
      console.log("ledger schema arena_markets is ready");
      break;
    }

    case "ledger-sync": {
      const ledger = openLedger();
      await migrateLedger(ledger);
      const authority = args.authority ? new PublicKey(args.authority) : keypair.publicKey;
      const reports = args.table ? [await syncTable(ledger, arena, await loadTable(arena, args))] : await syncAllTables(ledger, arena, authority);
      for (const r of reports) console.log(`  table ${r.tableId}: read ${r.transactionsRead} transaction(s), added ${r.rowsAdded} ledger row(s)`);
      if (!reports.length) console.log("no tables found for this authority");
      await closeLedger(ledger);
      break;
    }

    case "ledger-stats": {
      const ledger = openLedger();
      if (args.table) {
        const authority = args.authority ? new PublicKey(args.authority) : keypair.publicKey;
        for (const m of await tableActivity(ledger, config.cluster, authority, args.table)) {
          const state = m.resolved ? `  -> ${m.winningSide?.toUpperCase()}` : "";
          console.log(`  ${m.label.padEnd(28)} ${String(m.bettors).padStart(3)} bettor(s) ${String(m.trades).padStart(4)} trade(s) ${m.volumeUsdc.toFixed(2).padStart(10)} volume${state}`);
        }
      } else {
        const rows = await traction(ledger, config.cluster);
        if (!rows.length) console.log("ledger is empty: run ledger-sync first");
        for (const t of rows) {
          console.log(`  ${t.cluster}  collateral ${t.collateralMint}`);
          console.log(`    tables ${t.tables} | users ${t.users} | trades ${t.trades} | volume ${t.volumeUsdc.toFixed(2)} | fees ${t.feesUsdc.toFixed(4)} (arena ${t.arenaFeesUsdc.toFixed(4)}) | paid out ${t.paidOutUsdc.toFixed(2)}`);
        }
      }
      await closeLedger(ledger);
      break;
    }

    default:
      console.log("commands: wallet | faucet | mint-test-usdc | create | odds | bet | sell | positions | settle | claim | unwind | ledger-migrate | ledger-sync | ledger-stats");
      console.log("see the header of scripts/arena.ts for arguments");
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(`error: ${err?.message ?? err}`);
    process.exit(1);
  },
);
