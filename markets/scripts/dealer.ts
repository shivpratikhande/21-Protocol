/**
 * Dealer service: runs live Agent Arena tables against the pm-AMM on Solana and
 * tells the watch page what is happening at the table.
 *
 *   npm run dealer [-- --port 8787 --liquidity 400 --hand-secs 12 --no-crowd]
 *
 * One table at a time, opened on demand because every table costs SOL rent:
 *
 *   open    create the table's pm-AMM markets; they stop taking bets at `end_ts`
 *   play    deal a hand every --hand-secs and publish it
 *   close   the FINAL hand is dealt only after the cluster clock has passed
 *           `end_ts`, so nobody can bet on cards that are already public
 *   settle  resolve the winner group from the final chip counts, then pull the
 *           house's liquidity back out
 *
 *   GET  /table    the game feed (app/src/live/feed.ts). Odds and balances are
 *                  NOT here: the page reads them from the chain.
 *   POST /table    open a new table
 *   POST /faucet   { wallet } -> a little SOL and test USDC for a bettor (devnet)
 *
 * The deck: each hand is shuffled from sha256(seed : hand number). The sha256 of
 * the seed is published before the first card and the seed itself after
 * settlement, so anyone can replay the table and check the result that was
 * written to the pm-AMM.
 *
 * The game here is the built-in strategy agents. When the real agent runtime
 * arrives it replaces `deal()`; the market side stays as it is.
 *
 * This is a devnet service: POST /table and /faucet are open to anyone who can
 * reach the port. Put authentication in front before it handles real money.
 */
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  getMint,
} from "@solana/spl-token";
import {
  clusterApiUrl,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  sendAndConfirmTransaction,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import { createHash, randomBytes } from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { AGENTS, HANDS_PER_GAME, playHand, ranking, rng, STARTING_CHIPS } from "../../app/src/game/blackjack";
import type { FaucetGrant, LiveConfig, LiveFeed, LiveHand, LiveStatus, LiveTable } from "../../app/src/live/feed";
import {
  Arena,
  ArenaConfig,
  arenaNow,
  chainNow,
  claimTable,
  COLLATERAL_MINTS,
  collateralBalance,
  CREATE_MARGIN_SECS,
  createTableMarkets,
  fetchTableAccounts,
  fetchTableMarkets,
  getTableOdds,
  loadConfig,
  MarketSnapshot,
  MIN_MARKET_SECS,
  placeBet,
  quoteBuy,
  settleTable,
  Side,
  TableMarkets,
  unwindHouseLiquidity,
  USDC_UNIT,
} from "../src";
import { arenaFromKeypair, createConnection, defaultKeypairPath, loadKeypair } from "../src/node";
import { loadDotEnv, parseArgs, sleep } from "./lib";

const HANDS = HANDS_PER_GAME;
/** Betting window: the on-chain minimum market life plus time for the markets to land. */
const OPEN_SECS = MIN_MARKET_SECS + CREATE_MARGIN_SECS + 25;
/** Bettors get at least this long between "markets are up" and the first hand. */
const LOBBY_MIN_MS = 10_000;
/** A table's four markets cost about 0.115 SOL in rent and fees; do not start one with less than this. */
const TABLE_SOL = 0.13;

const FAUCET_SOL = 0.03; // rent for a bettor's outcome-token accounts, plus fees
const FAUCET_SOL_FLOOR = 0.012;
const FAUCET_USDC = 100;
const FAUCET_USDC_FLOOR = 50;
const FAUCET_COOLDOWN_MS = 15_000;
/** Most SOL one run of the dealer will give away. */
const FAUCET_SOL_BUDGET = 0.3;

/** Market-maker bot: after each hand it trades the pools toward what the chip counts imply. */
const CROWD_FLOAT_USDC = 1000;
const CROWD_SOL = 0.05;
const CROWD_SAMPLES = 800; // sampling noise of about 1.5 points
const CROWD_EDGE = 0.04; // ignore gaps smaller than 4 points: below that it would be trading on noise
const CROWD_PULL = 0.7; // close 70% of the gap per trade
const CROWD_MAX_USDC = 60;
const CROWD_TRADES_PER_HAND = 2;

const KEYS_DIR = path.resolve(__dirname, "..", "..", ".keys");
const STATE_FILE = path.join(KEYS_DIR, "dealer-table.json"); // holds the unrevealed seed
const CROWD_FILE = path.join(KEYS_DIR, "devnet-crowd.json");

const log = (msg: string) => console.log(`${new Date().toTimeString().slice(0, 8)}  ${msg}`);
/** One line for the log. A failed simulation keeps its reason on the line after "Simulation failed." */
const brief = (err: unknown) => {
  const lines = String((err as Error)?.message ?? err).split("\n").map((l) => l.trim()).filter(Boolean);
  const upTo = lines.findIndex((l) => l.startsWith("Logs:"));
  return lines.slice(0, upTo < 0 ? 2 : Math.min(upTo, 2)).join(" ").slice(0, 220);
};
const sleepUntil = (ms: number) => sleep(Math.max(0, ms - Date.now()));

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function retry<T>(what: string, attempts: number, fn: () => Promise<T>): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts) throw err;
      log(`${what} failed (${brief(err)}); retry ${i}/${attempts - 1}`);
      await sleep(2500 * i);
    }
  }
}

/** The deck of hand `n`: a 32-bit shuffle seed cut from sha256(seed : n). */
function handSeed(secret: Buffer, n: number): number {
  return createHash("sha256").update(secret).update(`:${n}`).digest().readUInt32LE(0);
}

/**
 * Each agent's chance of finishing first from here, by playing the rest of the
 * table many times with throwaway decks. This is what an informed bettor can
 * work out from public information: it never looks at the real seed.
 */
function fairChances(chips: number[], handsLeft: number): number[] {
  const random = rng((Math.random() * 2 ** 32) >>> 0);
  const wins = chips.map(() => 0);
  for (let s = 0; s < CROWD_SAMPLES; s++) {
    const c = [...chips];
    for (let h = 0; h < handsLeft; h++) {
      for (const a of playHand(h, c, random, "sim").agents) c[a.seat] += a.delta;
    }
    wins[ranking(c)[0]]++;
  }
  const raw = wins.map((w) => Math.min(0.96, Math.max(0.02, w / CROWD_SAMPLES)));
  const sum = raw.reduce((a, b) => a + b, 0);
  return raw.map((r) => r / sum);
}

/** USDC that moves `side`'s price to about `target`, capped at `max`. */
function stakeToReach(s: MarketSnapshot, side: Side, target: number, max: number): number {
  const after = (usdc: number) => quoteBuy(s, side, Math.round(usdc * USDC_UNIT)).priceAfter;
  if (after(max) <= target) return max;
  let lo = 0;
  let hi = max;
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) / 2;
    if (after(mid) < target) lo = mid;
    else hi = mid;
  }
  return Math.floor(lo * 100) / 100;
}

interface Options {
  port: number;
  liquidity: number;
  handMs: number;
  crowd: boolean;
}

type Stage = "creating" | "live" | "settled" | "done";

/** What survives a restart. Everything else is rebuilt from it and from the chain. */
interface Saved {
  tableId: string;
  secret: string;
  endTs: number;
  closesAt: number;
  firstHandAt: number;
  handMs: number;
  liquidity: number;
  stage: Stage;
}

interface Running {
  tableId: string;
  secret: Buffer;
  status: LiveStatus;
  progress: string | null;
  error: string | null;
  endTs: number;
  closesAt: number;
  firstHandAt: number;
  handMs: number;
  liquidity: number;
  markets: TableMarkets | null;
  chips: number[];
  hands: LiveHand[];
  ranking: number[] | null;
  crowdTrades: number;
}

class Dealer {
  private table: Running | null = null;
  /** Work on a finished table (claims, liquidity) that the next table waits for. */
  private background: Promise<void> = Promise.resolve();
  private canMint = false;
  private crowd: { keypair: Keypair; arena: Arena } | null = null;
  private faucetSolLeft = FAUCET_SOL_BUDGET;
  private lastGrant = new Map<string, number>();
  private readonly conn: Connection;
  private readonly arena: Arena;
  private readonly symbol: string;

  constructor(
    private readonly opts: Options,
    private readonly config: ArenaConfig,
    private readonly house: Keypair,
  ) {
    this.conn = createConnection(config); // one paced connection for everything the dealer sends
    this.arena = arenaFromKeypair(house, config, this.conn);
    const mint = config.collateralMint;
    this.symbol = mint.equals(COLLATERAL_MINTS.devnet.musdc) ? "mUSDC" : mint.equals(COLLATERAL_MINTS.devnet.circle) ? "USDC" : "tUSDC";
  }

  // --- start-up ---------------------------------------------------------------

  async boot(): Promise<void> {
    await this.syncClock();
    const mint = await getMint(this.conn, this.config.collateralMint);
    this.canMint = mint.mintAuthority?.equals(this.house.publicKey) ?? false;
    const [lamports, usdc] = await Promise.all([this.conn.getBalance(this.house.publicKey), collateralBalance(this.arena)]);
    log(`arena wallet ${this.house.publicKey.toBase58()}`);
    log(`  ${(lamports / LAMPORTS_PER_SOL).toFixed(4)} SOL, ${usdc.toFixed(2)} ${this.symbol} (${this.config.collateralMint.toBase58()})${this.canMint ? ", mint authority" : ""}`);
    log(`  cluster clock is ${Math.abs(this.arena.clockSkew ?? 0).toFixed(1)}s ${(this.arena.clockSkew ?? 0) < 0 ? "behind" : "ahead of"} this machine`);
    if (this.opts.crowd) await this.setUpCrowd();
    await this.resume();
  }

  /** Measure the cluster clock once and share it with every arena that prices or schedules. */
  private async syncClock(): Promise<void> {
    const skew = (await chainNow(this.conn)) - Date.now() / 1000;
    this.arena.clockSkew = skew;
    if (this.crowd) this.crowd.arena.clockSkew = skew;
  }

  /** Send SOL and / or collateral from the house. Collateral is minted when the house owns the mint. */
  private async fund(to: PublicKey, sol: number, usdc: number): Promise<string> {
    const house = this.house.publicKey;
    const mint = this.config.collateralMint;
    const tx = new Transaction();
    if (sol > 0 && !to.equals(house)) {
      tx.add(SystemProgram.transfer({ fromPubkey: house, toPubkey: to, lamports: Math.round(sol * LAMPORTS_PER_SOL) }));
    }
    if (usdc > 0) {
      const ata = getAssociatedTokenAddressSync(mint, to, true);
      const raw = BigInt(Math.round(usdc * USDC_UNIT));
      tx.add(createAssociatedTokenAccountIdempotentInstruction(house, ata, to, mint));
      if (this.canMint) tx.add(createMintToInstruction(mint, ata, house, raw));
      else tx.add(createTransferInstruction(getAssociatedTokenAddressSync(mint, house), ata, house, raw));
    }
    return sendAndConfirmTransaction(this.conn, tx, [this.house]);
  }

  private async setUpCrowd(): Promise<void> {
    if (!fs.existsSync(CROWD_FILE)) {
      fs.mkdirSync(KEYS_DIR, { recursive: true });
      fs.writeFileSync(CROWD_FILE, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
    }
    const keypair = loadKeypair(CROWD_FILE);
    const arena = arenaFromKeypair(keypair, this.config, this.conn);
    arena.clockSkew = this.arena.clockSkew;
    this.crowd = { keypair, arena };
    await this.topUpCrowd();
    log(`market-maker bot ${keypair.publicKey.toBase58()}`);
  }

  private async topUpCrowd(): Promise<void> {
    if (!this.crowd) return;
    const who = this.crowd.keypair.publicKey;
    const [lamports, usdc] = await Promise.all([this.conn.getBalance(who), collateralBalance(this.arena, who)]);
    const sol = lamports < (CROWD_SOL / 2) * LAMPORTS_PER_SOL ? CROWD_SOL - lamports / LAMPORTS_PER_SOL : 0;
    let grant = usdc < CROWD_FLOAT_USDC / 2 ? CROWD_FLOAT_USDC - usdc : 0;
    if (grant && !this.canMint) grant = Math.min(grant, Math.max(0, (await collateralBalance(this.arena)) - this.opts.liquidity * AGENTS.length));
    if (sol > 0 || grant > 0) await this.fund(who, sol, grant);
  }

  // --- persistence --------------------------------------------------------------

  private save(t: Running, stage: Stage): void {
    const saved: Saved = {
      tableId: t.tableId, secret: t.secret.toString("hex"), endTs: t.endTs, closesAt: t.closesAt,
      firstHandAt: t.firstHandAt, handMs: t.handMs, liquidity: t.liquidity, stage,
    };
    fs.mkdirSync(KEYS_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(saved), { mode: 0o600 });
  }

  /** Pick up the table a previous run of the dealer left behind. */
  private async resume(): Promise<void> {
    if (!fs.existsSync(STATE_FILE)) return;
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) as Saved;
    const markets = await fetchTableMarkets(this.arena, this.house.publicKey, saved.tableId);
    const accounts = markets ? await fetchTableAccounts(this.arena, markets) : null;
    if (!markets || !accounts || accounts.legs.some((m) => !m)) {
      log(`table ${saved.tableId} from the last run never finished opening: dropped`);
      fs.rmSync(STATE_FILE);
      return;
    }
    const t = this.blank(saved.tableId, Buffer.from(saved.secret, "hex"));
    Object.assign(t, {
      endTs: saved.endTs, closesAt: saved.closesAt, firstHandAt: saved.firstHandAt,
      handMs: saved.handMs, liquidity: saved.liquidity, markets, status: "live", progress: null,
    });
    this.table = t;
    if (accounts.legs.every((m) => m!.resolved)) {
      for (let n = 1; n <= HANDS; n++) this.deal(t, n, t.closesAt - (HANDS - n) * t.handMs);
      t.ranking = ranking(t.chips);
      t.status = "settled";
      log(`table ${t.tableId} from the last run is settled: ${AGENTS[t.ranking[0]].name} won`);
      if (saved.stage !== "done") this.background = this.unwind(t);
      return;
    }
    log(`resuming table ${t.tableId}`);
    void this.play(t).catch((err) => this.fail(t, err));
  }

  // --- a table's life -----------------------------------------------------------

  private blank(tableId: string, secret: Buffer): Running {
    return {
      tableId, secret, status: "creating", progress: "Checking the arena wallet", error: null,
      endTs: 0, closesAt: 0, firstHandAt: 0, handMs: this.opts.handMs, liquidity: this.opts.liquidity,
      markets: null, chips: AGENTS.map(() => STARTING_CHIPS), hands: [], ranking: null, crowdTrades: 0,
    };
  }

  /** POST /table */
  open(): void {
    const cur = this.table;
    if (cur && (cur.status === "creating" || cur.status === "live" || cur.status === "settling")) {
      throw new HttpError(409, "A table is already running");
    }
    const t = this.blank(`t${Math.floor(Date.now() / 1000).toString(36)}`, randomBytes(32));
    this.table = t;
    void this.create(t).catch((err) => this.fail(t, err));
  }

  private fail(t: Running, err: unknown): void {
    t.status = "failed";
    t.progress = null;
    t.error = brief(err);
    log(`table ${t.tableId} FAILED: ${t.error}`);
    if (t.markets && t.ranking) log(`  finish it by hand: npm run arena -- settle --table ${t.tableId} --ranking ${t.ranking.join(",")}`);
  }

  private async create(t: Running): Promise<void> {
    await this.background; // the last table's liquidity comes home first
    const sol = (await this.conn.getBalance(this.house.publicKey)) / LAMPORTS_PER_SOL;
    if (sol < TABLE_SOL) throw new Error(`The arena wallet has ${sol.toFixed(3)} SOL; a table needs about ${TABLE_SOL}`);
    const need = t.liquidity * AGENTS.length;
    const have = await collateralBalance(this.arena);
    if (have < need) {
      if (!this.canMint) throw new Error(`The arena wallet has ${have.toFixed(2)} ${this.symbol}; a table seeds ${need}`);
      await this.fund(this.house.publicKey, 0, need - have + 50);
    }
    await this.topUpCrowd();

    await this.syncClock();
    t.endTs = arenaNow(this.arena) + OPEN_SECS;
    t.closesAt = Math.round((t.endTs - (this.arena.clockSkew ?? 0)) * 1000);
    t.firstHandAt = t.closesAt - (HANDS - 1) * t.handMs;
    this.save(t, "creating");

    log(`table ${t.tableId}: opening markets, betting closes at ${new Date(t.closesAt).toTimeString().slice(0, 8)}`);
    t.markets = await retry("market creation", 2, () =>
      createTableMarkets(
        this.arena,
        { tableId: t.tableId, agents: AGENTS.map((a) => a.name), endTs: t.endTs, liquidityPerLegUsdc: t.liquidity },
        (label) => {
          t.progress = label.startsWith("create group") ? "Creating the winner market on Solana" : "Seeding a pm-AMM pool for each agent";
        },
      ),
    );
    // If the markets took long to land, fit the hands into what is left of the betting window.
    const room = t.closesAt - (Date.now() + LOBBY_MIN_MS);
    if (room < (HANDS - 1) * t.handMs) {
      t.handMs = Math.max(4000, Math.floor(room / (HANDS - 1)));
      t.firstHandAt = t.closesAt - (HANDS - 1) * t.handMs;
    }
    const spent = sol - (await this.conn.getBalance(this.house.publicKey)) / LAMPORTS_PER_SOL;
    log(`table ${t.tableId}: markets are live (${spent.toFixed(4)} SOL), first hand in ${Math.round((t.firstHandAt - Date.now()) / 1000)}s`);
    t.status = "live";
    t.progress = null;
    this.save(t, "live");
    await this.play(t);
  }

  /** Deal hand `n`: shuffle from the seed, let the agents play it, publish it. */
  private deal(t: Running, n: number, at: number): void {
    const hand = playHand(n, t.chips, rng(handSeed(t.secret, n)), t.tableId);
    for (const a of hand.agents) t.chips[a.seat] += a.delta;
    t.hands.push({ at, result: hand });
  }

  private async play(t: Running): Promise<void> {
    for (let n = t.hands.length + 1; n <= HANDS; n++) {
      const due = t.closesAt - (HANDS - n) * t.handMs;
      await sleepUntil(due);
      if (n === HANDS) await this.waitForClose(t);
      const onTime = Date.now() - due < t.handMs || n === HANDS;
      this.deal(t, n, onTime ? Date.now() : due);
      if (!onTime) continue; // catching up after a restart
      log(`table ${t.tableId}: hand ${n}  chips ${t.chips.join(" / ")}`);
      if (n < HANDS - 1) void this.crowdTrade(t, n, [...t.chips]);
    }
    await sleepUntil(t.hands[HANDS - 1].at + t.handMs);
    t.ranking = ranking(t.chips);
    t.status = "settling";
    t.progress = "Writing the result to the pm-AMM";
    log(`table ${t.tableId}: ${AGENTS[t.ranking[0]].name} wins; resolving on chain`);
    await retry("settlement", 4, () => settleTable(this.arena, t.markets!, { ranking: t.ranking! }));
    t.status = "settled";
    t.progress = null;
    this.save(t, "settled");
    log(`table ${t.tableId}: settled. Winning shares can be claimed.`);
    this.background = this.unwind(t);
  }

  /** Betting is closed for real once the cluster clock has passed end_ts. */
  private async waitForClose(t: Running): Promise<void> {
    for (;;) {
      try {
        const now = await chainNow(this.conn);
        if (now > t.endTs) return;
        await sleep(Math.min(Math.max((t.endTs - now) * 1000, 800), 2500));
      } catch (err) {
        log(`clock check failed (${brief(err)})`);
        await sleep(1500);
      }
    }
  }

  /** After settlement: the bot redeems its shares and the house takes its liquidity back. */
  private async unwind(t: Running): Promise<void> {
    try {
      if (this.crowd) await claimTable(this.crowd.arena, t.markets!);
      const r = await retry("liquidity unwind", 3, () => unwindHouseLiquidity(this.arena, t.markets!));
      log(`table ${t.tableId}: house liquidity back, +${r.usdcRecovered.toFixed(2)} ${this.symbol} of ${t.liquidity * AGENTS.length} seeded`);
      if (this.table === t) this.save(t, "done");
    } catch (err) {
      log(`table ${t.tableId}: unwind failed (${brief(err)}). Run: npm run arena -- unwind --table ${t.tableId}`);
    }
  }

  /** The market-maker bot reacts to a hand once viewers have seen how it ended. */
  private async crowdTrade(t: Running, afterHand: number, chips: number[]): Promise<void> {
    const crowd = this.crowd;
    if (!crowd || !t.markets) return;
    await sleep(t.handMs * 0.75);
    try {
      if (t.status !== "live" || t.endTs - arenaNow(this.arena) < 12) return;
      const fair = fairChances(chips, HANDS - afterHand);
      const odds = await getTableOdds(crowd.arena, t.markets);
      const moves = odds.agents
        .map((a) => ({ a, gap: fair[a.seat] - a.priceYes }))
        .filter((m) => m.a.open && Math.abs(m.gap) >= CROWD_EDGE)
        .sort((x, y) => Math.abs(y.gap) - Math.abs(x.gap))
        .slice(0, CROWD_TRADES_PER_HAND);
      if (!moves.length) return;
      // A one-sided table can use up the whole float: refill it before it runs dry.
      let purse = await collateralBalance(crowd.arena);
      if (purse < CROWD_MAX_USDC * CROWD_TRADES_PER_HAND) {
        await this.topUpCrowd();
        purse = await collateralBalance(crowd.arena);
      }
      for (const { a, gap } of moves) {
        // Too cheap: buy "wins". Too dear: buy "does not win", which pushes the price down.
        const side: Side = gap > 0 ? "yes" : "no";
        const from = side === "yes" ? a.priceYes : 1 - a.priceYes;
        const usdc = Math.min(stakeToReach(a, side, from + Math.abs(gap) * CROWD_PULL, CROWD_MAX_USDC), Math.floor(purse * 100) / 100);
        if (usdc < 0.25 || t.endTs - arenaNow(this.arena) < 8) continue;
        const { quote } = await placeBet(crowd.arena, { market: a.market, side, usdc, slippageBps: 400 });
        purse -= usdc;
        t.crowdTrades++;
        const yes = (p: number) => `${((side === "yes" ? p : 1 - p) * 100).toFixed(1)}%`;
        log(`  bot: ${usdc.toFixed(2)} on ${a.agent} ${side === "yes" ? "to win" : "not to win"}, ${yes(quote.priceBefore)} -> ${yes(quote.priceAfter)} (fair ${(fair[a.seat] * 100).toFixed(1)}%)`);
      }
    } catch (err) {
      log(`  bot: trade skipped (${brief(err)})`);
    }
  }

  // --- faucet -----------------------------------------------------------------

  /** POST /faucet: enough SOL for fees and token accounts, and test USDC to bet with. */
  private async faucet(address: string): Promise<FaucetGrant> {
    let to: PublicKey;
    try {
      to = new PublicKey(address);
    } catch {
      throw new HttpError(400, "That is not a Solana address");
    }
    if (Date.now() - (this.lastGrant.get(address) ?? 0) < FAUCET_COOLDOWN_MS) throw new HttpError(429, "One top-up every 15 seconds");
    this.lastGrant.set(address, Date.now());
    const [lamports, usdc] = await Promise.all([this.conn.getBalance(to), collateralBalance(this.arena, to)]);
    const sol = lamports < FAUCET_SOL_FLOOR * LAMPORTS_PER_SOL && this.faucetSolLeft >= FAUCET_SOL ? FAUCET_SOL : 0;
    const grant = usdc < FAUCET_USDC_FLOOR ? FAUCET_USDC - usdc : 0;
    if (!sol && !grant) return { sol: 0, usdc: 0, signature: null };
    if (grant && !this.canMint && (await collateralBalance(this.arena)) < grant + this.opts.liquidity * AGENTS.length) {
      throw new HttpError(503, `The arena wallet is out of ${this.symbol}`);
    }
    const signature = await this.fund(to, sol, grant);
    this.faucetSolLeft -= sol;
    log(`faucet: ${sol} SOL + ${grant.toFixed(2)} ${this.symbol} -> ${address}`);
    return { sol, usdc: grant, signature };
  }

  // --- http -------------------------------------------------------------------

  private view(t: Running, from: number): LiveTable {
    const handsFrom = Math.min(Math.max(from, 0), t.hands.length);
    return {
      tableId: t.tableId, status: t.status, progress: t.progress, error: t.error,
      endTs: t.endTs, closesAt: t.closesAt, firstHandAt: t.firstHandAt, handMs: t.handMs,
      hands: t.hands.slice(handsFrom), handsFrom, handCount: t.hands.length, ranking: t.ranking,
      seedCommit: createHash("sha256").update(t.secret).digest("hex"),
      seed: t.status === "settled" ? t.secret.toString("hex") : null,
      crowdTrades: t.crowdTrades,
    };
  }

  /** GET /table[?table=<id>&since=<hands already seen>] */
  private feed(query?: URLSearchParams): LiveFeed {
    const t = this.table;
    const since = t && query?.get("table") === t.tableId ? Number(query.get("since")) || 0 : 0;
    const config: LiveConfig = {
      cluster: this.config.cluster,
      rpcUrl: process.env.ARENA_PUBLIC_RPC_URL ?? clusterApiUrl(this.config.cluster),
      programId: this.config.programId.toBase58(),
      collateralMint: this.config.collateralMint.toBase58(),
      collateralSymbol: this.symbol,
      authority: this.house.publicKey.toBase58(),
      crowd: this.crowd?.keypair.publicKey.toBase58() ?? null,
      faucet: this.config.cluster === "devnet",
    };
    return { now: Date.now(), config, table: t ? this.view(t, since) : null };
  }

  listen(): void {
    const allowed = (process.env.DEALER_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const ok = (origin: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin) || allowed.includes(origin);

    const server = http.createServer((req, res) => {
      const origin = req.headers.origin;
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(body));
      };
      if (origin && ok(origin)) {
        res.setHeader("access-control-allow-origin", origin);
        res.setHeader("vary", "origin");
        res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
        res.setHeader("access-control-allow-headers", "content-type");
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204).end();
        return;
      }
      void (async () => {
        const url = new URL(req.url ?? "/", "http://dealer");
        try {
          // A page on some other site must not be able to spend the house's SOL.
          if (req.method === "POST" && origin && !ok(origin)) throw new HttpError(403, "Origin not allowed (see DEALER_ORIGINS)");
          if (req.method === "GET" && url.pathname === "/table") return send(200, this.feed(url.searchParams));
          if (req.method === "POST" && url.pathname === "/table") {
            this.open();
            return send(200, this.feed());
          }
          if (req.method === "POST" && url.pathname === "/faucet") {
            const body = await readJson(req);
            return send(200, await this.faucet(String(body.wallet ?? "")));
          }
          send(404, { error: "Not found" });
        } catch (err) {
          send(err instanceof HttpError ? err.status : 500, { error: brief(err) });
        }
      })();
    });
    server.listen(this.opts.port, () => {
      log(`dealer listening on http://localhost:${this.opts.port}  (GET /table, POST /table, POST /faucet)`);
      if (!this.table) log("no table is open: start one from the watch page, or  curl -X POST http://localhost:" + this.opts.port + "/table");
    });
  }
}

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 4096) reject(new HttpError(413, "Body too large"));
    });
    req.on("end", () => {
      try {
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch {
        reject(new HttpError(400, "Body must be JSON"));
      }
    });
    req.on("error", reject);
  });
}

async function main() {
  const { args } = parseArgs(["dealer", ...process.argv.slice(2)]);
  loadDotEnv();
  const config = loadConfig();
  if (config.cluster !== "devnet") throw new Error("the dealer service runs on devnet only for now");
  const opts: Options = {
    port: Number(args.port ?? process.env.DEALER_PORT ?? 8787),
    // Collateral seeded into each agent's pool. 400 lets a 10 USDC bet move the price about two points.
    liquidity: Number(args.liquidity ?? 400),
    handMs: Math.round(Number(args["hand-secs"] ?? 12) * 1000),
    crowd: !args["no-crowd"],
  };
  if (!(opts.liquidity > 0) || !(opts.handMs >= 4000)) throw new Error("--liquidity must be positive and --hand-secs at least 4");
  const dealer = new Dealer(opts, config, loadKeypair(defaultKeypairPath(config.cluster)));
  await dealer.boot();
  dealer.listen();
}

main().catch((err) => {
  console.error(`error: ${err?.message ?? err}`);
  process.exit(1);
});
