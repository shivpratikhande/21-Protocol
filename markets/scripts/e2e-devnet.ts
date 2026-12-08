/**
 * End-to-end devnet run of one Agent Arena table on the pm-AMM:
 *
 *   create markets -> bettors bet -> live cash-out -> betting closes on chain
 *   -> settle from the "game result" -> bettors claim -> house pulls liquidity
 *
 *   npm run e2e
 *
 * Uses the house wallet (ARENA_KEYPAIR) plus three throwaway bettor wallets that
 * it funds and sweeps back at the end. Takes about 7 minutes: pm-AMM markets must
 * live for at least 300 s before they can be resolved.
 */
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createBurnInstruction,
  createCloseAccountInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
  unpackAccount,
} from "@solana/spl-token";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  sendAndConfirmTransaction,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import { mapAnchorError } from "@pm-amm/sdk";
import * as fs from "fs";
import * as path from "path";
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
  MIN_MARKET_SECS,
  placeBet,
  settleTable,
  unwindHouseLiquidity,
  USDC_UNIT,
} from "../src";
import { arenaFromKeypair, createConnection, defaultKeypairPath, loadKeypair } from "../src/node";
import { balances, pct, printOdds, sleep, usd } from "./lib";

const AGENTS = ["Alpha", "Beta", "Gamma", "Delta"];
/** Full-size run: 25 per market of liquidity, 20 per bettor. Scaled down to fit a small balance. */
const FULL_LEG_USDC = 25;
const FULL_BETTOR_USDC = 20;
const FULL_NEED_USDC = FULL_LEG_USDC * (AGENTS.length + 1) + FULL_BETTOR_USDC * 3;
const BETTOR_SOL = 0.03;
/** Betting window: the on-chain minimum plus time for creation and the bets below. */
const GAME_SECS = MIN_MARKET_SECS + 75;

interface Trade {
  who: string;
  action: string;
  usdcLeg: number; // raw USDC that crossed the pool (fee base)
  signature: string;
}

const KEYS_DIR = path.resolve(__dirname, "..", "..", ".keys");

/**
 * Empty a throwaway wallet into the house: collateral is transferred, leftover
 * outcome shares are burned, token accounts are closed, then the SOL goes back.
 */
async function sweepWallet(conn: Connection, wallet: Keypair, house: PublicKey, collateralMint: PublicKey) {
  const owned = await conn.getTokenAccountsByOwner(wallet.publicKey, { programId: TOKEN_PROGRAM_ID });
  for (let i = 0; i < owned.value.length; i += 5) {
    const t = new Transaction();
    for (const { pubkey, account } of owned.value.slice(i, i + 5)) {
      const acc = unpackAccount(pubkey, account);
      if (acc.amount > 0n && acc.mint.equals(collateralMint)) {
        const houseAta = getAssociatedTokenAddressSync(collateralMint, house);
        t.add(
          createAssociatedTokenAccountIdempotentInstruction(wallet.publicKey, houseAta, house, collateralMint),
          createTransferInstruction(pubkey, houseAta, wallet.publicKey, acc.amount),
        );
      } else if (acc.amount > 0n) {
        t.add(createBurnInstruction(pubkey, acc.mint, wallet.publicKey, acc.amount));
      }
      t.add(createCloseAccountInstruction(pubkey, house, wallet.publicKey));
    }
    await sendAndConfirmTransaction(conn, t, [wallet]);
  }
  const lamports = await conn.getBalance(wallet.publicKey);
  if (lamports > 5000) {
    await sendAndConfirmTransaction(
      conn,
      new Transaction().add(SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: house, lamports: lamports - 5000 })),
      [wallet],
    );
  }
}

/** Bettor wallets left behind by an interrupted run: sweep them back before starting. */
async function recoverOrphans(conn: Connection, house: PublicKey, collateralMint: PublicKey) {
  if (!fs.existsSync(KEYS_DIR)) return;
  for (const file of fs.readdirSync(KEYS_DIR).filter((f) => /^e2e-.*-bettors\.json$/.test(f))) {
    const full = path.join(KEYS_DIR, file);
    const wallets: Keypair[] = JSON.parse(fs.readFileSync(full, "utf8")).map((k: number[]) => Keypair.fromSecretKey(Uint8Array.from(k)));
    console.log(`recovering ${wallets.length} bettor wallet(s) from an interrupted run (${file})`);
    for (const w of wallets) await sweepWallet(conn, w, house, collateralMint);
    fs.rmSync(full);
  }
}

async function main() {
  const config = loadConfig();
  if (config.cluster !== "devnet") throw new Error("the e2e script is devnet only");
  const house = loadKeypair(defaultKeypairPath(config.cluster));
  const conn = createConnection(config); // one paced connection shared by the house and every bettor
  const arena = arenaFromKeypair(house, config, conn);
  const sym = config.collateralSymbol;
  const trades: Trade[] = [];
  const step = (n: number, label: string) => console.log(`\n[${n}] ${label}`);

  // ---- preflight ---------------------------------------------------------
  await recoverOrphans(conn, house.publicKey, config.collateralMint);
  const start = await balances(arena, house.publicKey);
  const needSol = 0.05 * (AGENTS.length + 1) + BETTOR_SOL * 3 + 0.03;
  if (start.sol < needSol) throw new Error(`need about ${needSol.toFixed(2)} devnet SOL in the house wallet`);
  // Use the full sizes when the wallet can afford them, otherwise shrink every amount in proportion.
  const scale = Math.min(1, Math.floor(((start.collateral * 0.97) / FULL_NEED_USDC) * 100) / 100);
  if (scale < 0.03) throw new Error(`need at least ${(FULL_NEED_USDC * 0.03).toFixed(0)} ${sym} in the house wallet (have ${start.collateral.toFixed(2)})`);
  const amt = (full: number) => Math.round(full * scale * 100) / 100;
  const LEG_USDC = amt(FULL_LEG_USDC);
  const BETTOR_USDC = amt(FULL_BETTOR_USDC);
  if (scale < 1) console.log(`running at ${Math.round(scale * 100)}% size: ${LEG_USDC} ${sym} per market, ${BETTOR_USDC} per bettor`);

  // ---- 1. create the table's markets --------------------------------------
  const tableId = `e${Math.floor(Date.now() / 1000).toString(36)}`;
  step(1, `create pm-AMM markets for table ${tableId}`);
  const endTs = (await chainNow(conn)) + GAME_SECS;
  const created = await createTableMarkets(
    arena,
    { tableId, agents: AGENTS, endTs, liquidityPerLegUsdc: LEG_USDC, headToHead: [[0, 1]] },
    (label) => console.log(`  ${label}`),
  );
  console.log(`  group ${explorerAccount(created.group, config.cluster)}`);
  const afterCreate = await balances(arena, house.publicKey);
  console.log(`  cost: ${(start.sol - afterCreate.sol).toFixed(4)} SOL rent+fees, ${(start.collateral - afterCreate.collateral).toFixed(2)} ${sym} seeded as liquidity`);
  printOdds(await getTableOdds(arena, created));

  // ---- 2. fund three bettors ---------------------------------------------
  step(2, "fund three bettor wallets");
  const names = ["Alice", "Bob", "Carol"];
  const bettors = names.map(() => Keypair.generate());
  const keyFile = path.join(KEYS_DIR, `e2e-${tableId}-bettors.json`);
  fs.writeFileSync(keyFile, JSON.stringify(bettors.map((k) => Array.from(k.secretKey))), { mode: 0o600 });
  const houseAta = getAssociatedTokenAddressSync(config.collateralMint, house.publicKey);
  const fund = new Transaction();
  for (const b of bettors) {
    const ata = getAssociatedTokenAddressSync(config.collateralMint, b.publicKey);
    fund.add(
      SystemProgram.transfer({ fromPubkey: house.publicKey, toPubkey: b.publicKey, lamports: BETTOR_SOL * LAMPORTS_PER_SOL }),
      createAssociatedTokenAccountIdempotentInstruction(house.publicKey, ata, b.publicKey, config.collateralMint),
      createTransferInstruction(houseAta, ata, house.publicKey, Math.round(BETTOR_USDC * USDC_UNIT)),
    );
  }
  await sendAndConfirmTransaction(conn, fund, [house]);
  const arenas: Arena[] = bettors.map((b) => arenaFromKeypair(b, config, conn));
  const [alice, bob, carol] = arenas;

  // Bettors discover the markets from (arena authority, table id) alone.
  const table = await fetchTableMarkets(alice, house.publicKey, tableId);
  if (!table) throw new Error("bettor could not find the table's markets on chain");
  if (table.legs.length !== AGENTS.length || table.headToHead.length !== 1) throw new Error("discovered table is incomplete");
  console.log(`  bettors found ${table.legs.length} agent legs + ${table.headToHead.length} head-to-head from the table id`);

  // ---- 3. bets ------------------------------------------------------------
  step(3, "bets move the odds");
  const bet = async (who: string, a: Arena, seat: number, usdc: number) => {
    const { signature, quote } = await betOnAgent(a, table, seat, usdc);
    trades.push({ who, action: `bet ${usdc} on ${AGENTS[seat]}`, usdcLeg: quote.amountIn, signature });
    console.log(
      `  ${who} bets ${usdc} on ${AGENTS[seat]}: ${usd(quote.sharesOut)} shares @ ${quote.avgPrice.toFixed(3)}, pool ${pct(quote.priceBefore)} -> ${pct(quote.priceAfter)}`,
    );
  };
  await bet("Alice", alice, 0, amt(10));
  await bet("Bob", bob, 2, amt(6));
  await bet("Carol", carol, 0, amt(5));
  {
    const { signature, quote } = await placeBet(alice, { market: table.headToHead[0].market, side: "yes", usdc: amt(4) });
    trades.push({ who: "Alice", action: `bet ${amt(4)} on Alpha beats Beta`, usdcLeg: quote.amountIn, signature });
    console.log(`  Alice bets ${amt(4)} on "Alpha beats Beta": ${usd(quote.sharesOut)} shares, pool ${pct(quote.priceBefore)} -> ${pct(quote.priceAfter)}`);
  }
  {
    const { signature, quote } = await placeBet(carol, { market: table.legs[1].market, side: "no", usdc: amt(3) });
    trades.push({ who: "Carol", action: `bet ${amt(3)} against Beta`, usdcLeg: quote.amountIn, signature });
    console.log(`  Carol bets ${amt(3)} AGAINST Beta: ${usd(quote.sharesOut)} NO shares, NO ${pct(quote.priceBefore)} -> ${pct(quote.priceAfter)}`);
  }
  printOdds(await getTableOdds(arena, table));

  // ---- 4. live cash-out ---------------------------------------------------
  step(4, "Bob cashes out half his Gamma position mid-game");
  {
    const pos = (await getPositions(bob, table)).find((p) => p.market.equals(table.legs[2].market));
    if (!pos) throw new Error("Bob has no Gamma position");
    const { signature, quote } = await cashOut(bob, { market: table.legs[2].market, shares: Math.floor(pos.yes / 2) });
    const gross = quote.usdcOut + quote.fee;
    trades.push({ who: "Bob", action: "sell half of Gamma", usdcLeg: gross, signature });
    console.log(`  sold ${usd(quote.sharesIn)} shares for ${usd(quote.usdcOut)} ${sym} (fee ${usd(quote.fee)})`);
  }

  // ---- 5. wait for the on-chain close ------------------------------------
  step(5, "wait for betting to close on chain (pm-AMM stops swaps at end_ts)");
  for (;;) {
    const left = table.endTs - (await chainNow(conn));
    if (left < 0) break;
    console.log(`  ${left}s left`);
    await sleep(Math.min(Math.max(left, 1) * 1000 + 1500, 30_000));
  }
  try {
    await carol.pm.send.swap(table.legs[0].market, "usdcToYes", 100_000, 0);
    throw new Error("a bet was accepted after the close");
  } catch (err) {
    const name = mapAnchorError(err)?.name;
    if (name !== "MarketExpired") throw err;
    console.log("  late bet rejected by the program: MarketExpired");
  }

  // ---- 6. settle from the game result ------------------------------------
  step(6, "settle: Alpha wins, then Gamma, Delta, Beta");
  await settleTable(arena, table, { ranking: [0, 2, 3, 1] }, (label) => console.log(`  ${label}`));
  printOdds(await getTableOdds(arena, table));

  // ---- 7. claims ----------------------------------------------------------
  step(7, "bettors claim");
  const finals: number[] = [];
  for (let i = 0; i < arenas.length; i++) {
    const r = await claimTable(arenas[i], table);
    const bal = (await balances(arenas[i], bettors[i].publicKey)).collateral;
    finals.push(bal);
    console.log(`  ${names[i].padEnd(6)} claimed ${r.usdcReceived.toFixed(2)} -> ${bal.toFixed(2)} ${sym} (started with ${BETTOR_USDC}, P&L ${(bal - BETTOR_USDC >= 0 ? "+" : "") + (bal - BETTOR_USDC).toFixed(2)})`);
  }

  // ---- 8. house unwinds ---------------------------------------------------
  step(8, "house pulls its liquidity back");
  const unwind = await unwindHouseLiquidity(arena, table, (label) => console.log(`  ${label}`));
  console.log(`  recovered ${unwind.usdcRecovered.toFixed(2)} ${sym} of ${(LEG_USDC * (AGENTS.length + 1)).toFixed(2)} seeded`);

  // ---- 9. sweep bettor wallets back --------------------------------------
  step(9, "sweep bettor wallets back to the house");
  for (const b of bettors) await sweepWallet(conn, b, house.publicKey, config.collateralMint);
  fs.rmSync(keyFile);

  // ---- report -------------------------------------------------------------
  const end = await balances(arena, house.publicKey);
  const volume = trades.reduce((acc, t) => acc + t.usdcLeg, 0);
  const fees = trades.reduce((acc, t) => acc + Math.floor(t.usdcLeg * 0.02), 0);
  const creatorFees = trades.reduce((acc, t) => acc + (Math.floor(t.usdcLeg * 0.02) - Math.floor(Math.floor(t.usdcLeg * 0.02) / 2)), 0);
  const bettorPnl = finals.reduce((acc, f) => acc + (f - BETTOR_USDC), 0);
  const net = end.collateral - start.collateral;
  console.log("\n================ result ================");
  console.log(`table            ${tableId}`);
  console.log(`trades           ${trades.length} on-chain swaps by 3 wallets, ${usd(volume)} ${sym} volume`);
  console.log(`pm-AMM fees      ${usd(fees)} ${sym} (2%): ${usd(creatorFees)} to the arena, ${usd(fees - creatorFees)} to the protocol DAO`);
  const houseOwn = net - bettorPnl; // bettor wallets were swept back, so net = house + bettors
  console.log(`bettors' net P&L ${bettorPnl.toFixed(2)} ${sym}`);
  console.log(`house P&L        ${houseOwn.toFixed(2)} ${sym}  (creator fees +${usd(creatorFees)}, market-making ${(houseOwn - creatorFees / USDC_UNIT).toFixed(2)})`);
  console.log(`SOL spent        ${(start.sol - end.sol).toFixed(4)} (rent for 5 markets + tx fees)`);
  // Conservation: the only USDC that left house + bettors is the protocol DAO's fee share.
  const leakTol = 0.05;
  const leak = -net - (fees - creatorFees) / USDC_UNIT;
  console.log(`conservation     house+bettors ${net.toFixed(4)}; DAO received ${usd(fees - creatorFees)}; unaccounted ${leak.toFixed(4)} ${sym}`);

  const outDir = path.resolve(__dirname, "..", "runs");
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `${tableId}.json`);
  fs.writeFileSync(
    outFile,
    JSON.stringify(
      {
        cluster: config.cluster,
        collateral: config.collateralMint.toBase58(),
        tableId,
        authority: house.publicKey.toBase58(),
        group: table.group.toBase58(),
        legs: table.legs.map((l) => ({ seat: l.seat, agent: l.agent, market: l.market.toBase58() })),
        headToHead: table.headToHead.map((h) => ({ a: h.a, b: h.b, market: h.market.toBase58() })),
        trades: trades.map((t) => ({ ...t, usdcLeg: t.usdcLeg / USDC_UNIT, explorer: explorerTx(t.signature, config.cluster) })),
        volumeUsdc: volume / USDC_UNIT,
        feesUsdc: fees / USDC_UNIT,
        creatorFeesUsdc: creatorFees / USDC_UNIT,
        bettorPnlUsdc: bettorPnl,
        housePnlUsdc: houseOwn,
        unaccountedUsdc: leak,
      },
      null,
      2,
    ),
  );
  console.log(`\nrun saved to ${outFile}`);
  if (Math.abs(leak) > leakTol) throw new Error(`conservation check failed: ${leak.toFixed(4)} ${sym} unaccounted`);
  console.log("E2E OK");
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error("\nE2E FAILED:", err);
    process.exit(1);
  },
);
