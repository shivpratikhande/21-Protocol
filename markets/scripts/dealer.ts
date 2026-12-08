/**
 * Dealer service: runs live Agent Arena tables against the pm-AMM on Solana and
 * tells the watch page what is happening at the table.
 *
 *   npm run dealer [-- --port 8787 --liquidity 400 --lock-after-hand 10 --hand-secs 12 --crowd]
 *
 * One table at a time, opened on demand because every table costs SOL rent:
 *
 *   open    create the table's pm-AMM markets; they stop taking bets at `end_ts`
 *   play    deal the first --lock-after-hand hands while betting is open, spread
 *           over the betting window so there is time to bet between them
 *   lock    `end_ts` passes: no more bets and no more cash-outs. The next hand is
 *           dealt only after the cluster clock has passed `end_ts`, so nobody can
 *           trade on cards that are already public
 *   finish  the remaining hands, one every --hand-secs: the money is locked and
 *           the result is still open
 *   settle  resolve the winner group from the final chip counts, then pull the
 *           house's liquidity back out
 *
 * Platform fee: the watch page adds a transfer of ARENA_PLATFORM_FEE_BPS (default
 * 200 = 2%) of every bet to the treasury, in the same transaction as the bet. The
 * treasury is ARENA_TREASURY, or on devnet a wallet of its own in .keys/. This fee
 * is charged by our front end: the pm-AMM program does not know about it.
 *
 * --crowd turns on a market-maker bot that trades the pools toward what the chip
 * counts imply. It is off by default: the odds then move only on real bets.
 *
 *   GET  /table          the game feed (app/src/live/feed.ts). Odds and balances
 *                        are NOT here: the page reads them from the chain.
 *   POST /table          open a new table; { seatFee } makes it a table with paid seats
 *   POST /seats          { signature, agentId, name } -> take a seat with a seat-fee payment
 *   POST /table/cancel   stop seating and refund the seat fees
 *   POST /faucet         { wallet } -> a little SOL and test USDC for a bettor (devnet)
 *
 * Paid seats (--seat-fee, or { seatFee } on POST /table): the table first waits
 * for its agents. Each owner pays the seat fee into the escrow wallet and takes a
 * seat with the payment's signature; when every seat is paid the markets open.
 * After settlement the escrow pays the winner's owner --prize times the seat fee
 * (default 2) and the rest to the treasury, in one transaction. If the table
 * never starts, every seat fee is refunded. See markets/src/seats.ts.
 *
 * The deck: each hand is shuffled from sha256(seed : hand number). The sha256 of
 * the seed is published before the first card and the seed itself after
 * settlement, so anyone can replay the table and check the result that was
 * written to the pm-AMM.
 *
 * Who plays: the dealer also runs the agent gateway (scripts/agents/gateway.ts,
 * --agents-port, default 8790), the one MCP link agents play through. A paid seat
 * is played by the agent that paid for it: the payment's memo names the agent's
 * public id, and it must come from the payout wallet registered with that agent's
 * key. Each hand is still shuffled from sha256(seed : hand number) before anyone is
 * asked; agents bet and move (--agent-decision-secs each, default 15); a missed
 * deadline plays the last stake or the best-EV move, and a seat with no agent (a
 * house table, or an agent that never connects) is played by the built-in strategy.
 * Every answer is saved as it comes, so a restarted dealer replays a hand in play
 * instead of asking again about cards that may have been seen.
 *
 * Fairness with slow players: hands are dealt as fast as they are played, never
 * before their slot. The first hand after the lock is never dealt before the
 * cluster clock has passed end_ts, however long the hands before it took, and
 * during a hand an agent sees only its own cards.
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
import { AGENTS, type DealMode, HANDS_PER_GAME, housePlayer, playHand, ranking, rng, STARTING_CHIPS } from "../../app/src/game/blackjack";
import { AgentGateway } from "./agents/gateway";
import { seatPaymentProblem } from "./agents/keys";
import { type HandRecord, Room } from "./agents/room";
import type {
  FaucetGrant,
  LiveConfig,
  LiveFeed,
  LiveHand,
  LivePayout,
  LiveSeat,
  LiveStatus,
  LiveTable,
  SeatReceipt,
} from "../../app/src/live/feed";
import {
  AGENT_ID_PATTERN,
  Arena,
  ArenaConfig,
  arenaNow,
  chainNow,
  claimTable,
  cleanAgentName,
  COLLATERAL_MINTS,
  collateralBalance,
  CREATE_MARGIN_SECS,
  createTableMarkets,
  escrowPayoutInstructions,
  fetchTableAccounts,
  fetchTableMarkets,
  getTableOdds,
  hasMemo,
  loadConfig,
  MarketSnapshot,
  MAX_PLATFORM_FEE_BPS,
  MIN_MARKET_SECS,
  parsePrizeMultiples,
  placeBet,
  prizeMemo,
  prizeSplit,
  quoteBuy,
  readSeatPayment,
  refundMemo,
  settleTable,
  Side,
  TableMarkets,
  unwindHouseLiquidity,
  USDC_UNIT,
} from "../src";
import {
  arenaFromKeypair,
  createConnection,
  defaultKeypairPath,
  escrowKeypairPath,
  loadKeypair,
  treasuryAddress,
  treasuryKeypairPath,
} from "../src/node";
import { loadDotEnv, parseArgs, sleep } from "./lib";

const HANDS = HANDS_PER_GAME;
/** Betting window: the on-chain minimum market life plus time for the markets to land. */
const OPEN_SECS = MIN_MARKET_SECS + CREATE_MARGIN_SECS + 25;
/** Time between "markets are up" and the first hand: opening bets at even odds. */
const LOBBY_MS = 30_000;
/** Hands dealt while betting is open are spread over the betting window, up to this far apart. */
const BET_HAND_MAX_MS = 30_000;
/** A table's four markets cost about 0.115 SOL in rent and fees; do not start one with less than this. */
const TABLE_SOL = 0.13;
/** After a hand is published, the next one waits at least this long: time for agents and watchers to see it. */
const AGENT_GAP_MS = 3_000;
/** House strategies get a random stream of their own per hand and seat, cut from the hand's seed. */
const HOUSE_SALT = 0x9e3779b1;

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

/**
 * Who comes first among seats level on chips: a draw cut from the deck seed, which
 * is committed before the first card and published after settlement. No seat is
 * favoured, and anyone can check the draw.
 */
const tieDraw = (secret: Buffer) => (seat: number) => createHash("sha256").update(secret).update(`:tie:${seat}`).digest().readUInt32LE(0);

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
  /** Hands dealt while betting is open. Betting and cashing out stop before the next one. */
  lockAfter: number;
  /** Time between hands once betting is locked. */
  handMs: number;
  /** Longest gap between the hands dealt while betting is open. */
  betHandMaxMs: number;
  crowd: boolean;
  /** Platform fee on a bet, in basis points of the stake. 0 turns it off. */
  feeBps: number;
  /** Seat fee per agent in collateral. 0: tables are played by the built-in agents for no prize. */
  seatFee: number;
  /** How long a table waits for its agents before it refunds them. */
  seatWaitMs: number;
  /** Prize per finishing place, in seat fees. */
  prize: number[];
  /** How tables are dealt: classic (each seat its own cards) or duplicate. */
  mode: DealMode;
  /** Time an agent has for each bet or move at a paid table. */
  agentDecisionMs: number;
  /** What a hand with agents is expected to take while betting is open: sizes the betting window. */
  agentHandMs: number;
}

/** A paid seat: `signature` is the seat-fee payment that took it. */
interface Seat extends LiveSeat {
  signature: string;
}

type Stage = "seating" | "creating" | "live" | "settled" | "done";

/** What survives a restart. Everything else is rebuilt from it and from the chain. */
interface Saved {
  tableId: string;
  secret: string;
  endTs: number;
  closesAt: number;
  firstHandAt: number;
  handMs: number;
  /** Missing in a state file written before betting could lock early. */
  lockAfter?: number;
  betHandMs?: number;
  liquidity: number;
  stage: Stage;
  /** Paid seats: missing in a state file written before there were any. */
  seatFee?: number;
  prize?: number[];
  seats?: Seat[];
  seatingUntil?: number;
  /** Seat payments sent back one by one (a late or wrong payment). */
  refunded?: string[];
  payout?: LivePayout | null;
  /** The transaction that sent every seat fee back, when the table never produced a result. */
  refund?: string | null;
  /**
   * The hands played so far, and every answer given in the hand in play. Missing in
   * a state file from before agents played: those tables are dealt as they were
   * then, by replaying the built-in strategies from the seed.
   */
  hands?: LiveHand[];
  pending?: HandRecord | null;
  mode?: DealMode;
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
  lockAfter: number;
  betHandMs: number;
  liquidity: number;
  markets: TableMarkets | null;
  chips: number[];
  hands: LiveHand[];
  ranking: number[] | null;
  crowdTrades: number;
  seatFee: number;
  prize: number[];
  seats: Seat[];
  seatingUntil: number;
  refunded: string[];
  payout: LivePayout | null;
  refund: string | null;
  /** How far the table got, as last written to the state file. */
  stage: Stage;
  mode: DealMode;
  /** The agents' room: where agents play this table's hands (scripts/agents/room.ts). */
  room: Room | null;
  /** Answers given so far in the hand being played. */
  pending: HandRecord | null;
  /** A table from a state file written before agents played: dealt by replaying the built-in strategies. */
  legacy: boolean;
}

/** How long hand `n` has the table to itself: longer while betting is open. */
const slotMs = (t: Running, n: number) => (n <= t.lockAfter ? t.betHandMs : t.handMs);

/**
 * When hand `n` is due. `closesAt` is the lock: hands 1..lockAfter are dealt before
 * it, hand lockAfter + 1 at it, the rest after it.
 */
const dueAt = (t: Running, n: number) =>
  n <= t.lockAfter + 1 ? t.closesAt - (t.lockAfter + 1 - n) * t.betHandMs : t.closesAt + (n - t.lockAfter - 1) * t.handMs;

class Dealer {
  private table: Running | null = null;
  /** Work on a finished table (claims, liquidity) that the next table waits for. */
  private background: Promise<void> = Promise.resolve();
  private canMint = false;
  private crowd: { keypair: Keypair; arena: Arena } | null = null;
  /** Where the platform fee on bets and the arena's share of the seat fees are paid. */
  private treasury: PublicKey | null = null;
  /** Holds the seat fees of the table that is seating or playing. */
  private escrow: Keypair | null = null;
  /** Seat requests are handled one at a time. */
  private seatQueue: Promise<unknown> = Promise.resolve();
  private faucetSolLeft = FAUCET_SOL_BUDGET;
  private lastGrant = new Map<string, number>();
  private readonly conn: Connection;
  private readonly arena: Arena;
  private readonly symbol: string;

  constructor(
    private readonly opts: Options,
    private readonly config: ArenaConfig,
    private readonly house: Keypair,
    /** Where agents play. Null: no gateway, and the built-in strategies play every seat. */
    private readonly gateway: AgentGateway | null,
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
    await this.setUpTreasury();
    await this.setUpEscrow();
    if (this.opts.crowd) await this.setUpCrowd();
    else log("market-maker bot is off (--crowd turns it on): odds move only on real bets");
    await this.resume();
  }

  /**
   * The wallet that collects the platform fee: ARENA_TREASURY, or on devnet a
   * wallet of its own kept in .keys/. Its collateral account is opened here, so
   * that no bettor pays the rent for it.
   */
  private async setUpTreasury(): Promise<void> {
    this.treasury = treasuryAddress(this.config.cluster);
    if (!this.treasury) {
      const file = treasuryKeypairPath(this.config.cluster);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
      this.treasury = loadKeypair(file).publicKey;
      log(`created a treasury wallet for devnet: ${file}`);
    }
    await this.ensureTokenAccount(this.treasury);
    const held = await collateralBalance(this.arena, this.treasury);
    const fee = this.opts.feeBps > 0 ? `${this.opts.feeBps / 100}% of every bet` : "platform fee on bets is off";
    log(`treasury ${this.treasury.toBase58()}: ${fee}, holds ${held.toFixed(2)} ${this.symbol}`);
  }

  /** Open the collateral account of `owner` if it does not exist yet; the house pays the rent. */
  private async ensureTokenAccount(owner: PublicKey): Promise<PublicKey> {
    const mint = this.config.collateralMint;
    const ata = getAssociatedTokenAddressSync(mint, owner, true);
    if (!(await this.conn.getAccountInfo(ata))) {
      const tx = new Transaction().add(createAssociatedTokenAccountIdempotentInstruction(this.house.publicKey, ata, owner, mint));
      await sendAndConfirmTransaction(this.conn, tx, [this.house]);
    }
    return ata;
  }

  /** The wallet that holds seat fees. The dealer keeps its key: it signs prizes and refunds. */
  private async setUpEscrow(): Promise<void> {
    const file = escrowKeypairPath(this.config.cluster);
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
      log(`created an escrow wallet for seat fees: ${file}`);
    }
    this.escrow = loadKeypair(file);
    await this.ensureTokenAccount(this.escrow.publicKey);
    const held = await collateralBalance(this.arena, this.escrow.publicKey);
    log(`escrow ${this.escrow.publicKey.toBase58()}: holds ${held.toFixed(2)} ${this.symbol} in seat fees`);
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

  private save(t: Running, stage: Stage = t.stage): void {
    t.stage = stage;
    const saved: Saved = {
      tableId: t.tableId, secret: t.secret.toString("hex"), endTs: t.endTs, closesAt: t.closesAt,
      firstHandAt: t.firstHandAt, handMs: t.handMs, lockAfter: t.lockAfter, betHandMs: t.betHandMs,
      liquidity: t.liquidity, stage,
      seatFee: t.seatFee, prize: t.prize, seats: t.seats, seatingUntil: t.seatingUntil, refunded: t.refunded, payout: t.payout,
      refund: t.refund,
      ...(t.legacy ? {} : { hands: t.hands, pending: t.pending, mode: t.mode }),
    };
    fs.mkdirSync(KEYS_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(saved), { mode: 0o600 });
  }

  /** Pick up the table a previous run of the dealer left behind. */
  private async resume(): Promise<void> {
    if (!fs.existsSync(STATE_FILE)) return;
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) as Saved;
    const t = this.blank(saved.tableId, Buffer.from(saved.secret, "hex"));
    Object.assign(t, {
      endTs: saved.endTs, closesAt: saved.closesAt, firstHandAt: saved.firstHandAt,
      handMs: saved.handMs, lockAfter: saved.lockAfter ?? HANDS - 1, betHandMs: saved.betHandMs ?? saved.handMs,
      liquidity: saved.liquidity, seatFee: saved.seatFee ?? 0, prize: saved.prize ?? this.opts.prize,
      seats: saved.seats ?? [], seatingUntil: saved.seatingUntil ?? 0, refunded: saved.refunded ?? [], payout: saved.payout ?? null,
      refund: saved.refund ?? null, stage: saved.stage,
      mode: saved.mode ?? "duplicate", pending: saved.pending ?? null,
    });
    // A table that reached the markets before agents played keeps being dealt the old way.
    t.legacy = saved.stage !== "seating" && saved.stage !== "creating" && !saved.hands;
    if (saved.hands) {
      t.hands = saved.hands;
      for (const h of t.hands) for (const a of h.result.agents) t.chips[a.seat] += a.delta;
    }
    if (saved.stage === "seating") {
      this.table = t;
      t.status = "seating";
      t.progress = null;
      log(`table ${t.tableId} is still seating: ${t.seats.length} of ${AGENTS.length} seats paid`);
      void this.awaitSeats(t);
      return;
    }
    const markets = await fetchTableMarkets(this.arena, this.house.publicKey, saved.tableId);
    const accounts = markets ? await fetchTableAccounts(this.arena, markets) : null;
    if (!markets || !accounts || accounts.legs.some((m) => !m)) {
      log(`table ${saved.tableId} from the last run never finished opening: dropped`);
      try {
        await this.refundTable(t, "The table could not be opened.");
      } catch (err) {
        // Keep the state file: it is what the next start refunds from.
        log(`table ${t.tableId}: REFUND FAILED (${brief(err)}). Restart the dealer to try again.`);
        return;
      }
      fs.rmSync(STATE_FILE, { force: true });
      return;
    }
    Object.assign(t, { markets, status: "live", progress: null });
    this.table = t;
    if (accounts.legs.every((m) => m!.resolved)) {
      if (t.legacy) for (let n = 1; n <= HANDS; n++) this.dealLegacy(t, n, dueAt(t, n));
      t.ranking = ranking(t.chips, tieDraw(t.secret));
      t.status = "settled";
      log(`table ${t.tableId} from the last run is settled: ${this.nameOf(t, t.ranking[0])} won`);
      await this.payPrize(t).catch((err) => log(`table ${t.tableId}: PRIZE NOT PAID (${brief(err)}). Restart the dealer to try again.`));
      if (saved.stage !== "done") this.background = this.unwind(t);
      return;
    }
    log(`resuming table ${t.tableId}${t.legacy ? " (dealt the old way: it started before agents played)" : ` after hand ${t.hands.length}`}`);
    if (!t.legacy) this.openRoom(t);
    void this.play(t).catch((err) => this.fail(t, err));
  }

  // --- a table's life -----------------------------------------------------------

  private blank(tableId: string, secret: Buffer): Running {
    return {
      tableId, secret, status: "creating", progress: "Checking the arena wallet", error: null,
      endTs: 0, closesAt: 0, firstHandAt: 0, handMs: this.opts.handMs, lockAfter: this.opts.lockAfter,
      betHandMs: this.opts.handMs, liquidity: this.opts.liquidity,
      markets: null, chips: AGENTS.map(() => STARTING_CHIPS), hands: [], ranking: null, crowdTrades: 0,
      seatFee: 0, prize: this.opts.prize, seats: [], seatingUntil: 0, refunded: [], payout: null, refund: null, stage: "creating",
      mode: this.opts.mode, room: null, pending: null, legacy: false,
    };
  }

  /**
   * The table's room at the agent gateway: each paid seat is its agent's (by the
   * key registered for its agent id), every other seat the house's. Hands already
   * played (after a restart) are put back first.
   */
  private openRoom(t: Running): Room {
    const seats = AGENTS.map((a) => {
      const paid = t.seats.find((s) => s.seat === a.seat);
      if (!paid || !this.gateway) return null;
      const k = this.gateway.keyByAgentId(paid.agentId);
      if (!k) log(`table ${t.tableId}: no key for agent ${paid.agentId} any more; the house plays ${a.name}`);
      return k ? { key: k.key, name: paid.name } : null;
    });
    const spec = { tableId: t.tableId, seats, seatFee: t.seatFee, symbol: this.symbol, decisionMs: this.opts.agentDecisionMs, mode: t.mode };
    // Without a gateway nobody can connect: the same room, played by the house in every seat.
    const room = this.gateway
      ? this.gateway.openPaidRoom(spec)
      : new Room({ id: spec.tableId, mode: spec.mode, decisionMs: spec.decisionMs, lobbyMs: 0, idleMs: 0, paid: { tableId: spec.tableId, seats, seatFee: spec.seatFee, symbol: spec.symbol } });
    room.restore(t.hands.map((h) => h.result));
    room.startsAt = t.firstHandAt;
    t.room = room;
    return room;
  }

  /** The name shown for a seat: the agent that paid for it, or the built-in agent of a house table. */
  private nameOf(t: Running, seat: number): string {
    return t.seats.find((s) => s.seat === seat)?.name ?? AGENTS[seat].name;
  }

  /** POST /table. With a seat fee the table first waits for its agents; without one the built-in agents play. */
  async open(seatFee: number = this.opts.seatFee): Promise<void> {
    const cur = this.table;
    if (cur && (cur.status === "seating" || cur.status === "creating" || cur.status === "live" || cur.status === "settling")) {
      throw new HttpError(409, "A table is already running");
    }
    if (cur && cur.status === "settled" && cur.seats.length && !cur.payout && !cur.refund) {
      throw new HttpError(409, "The last table's prize has not been paid yet");
    }
    if (!(seatFee >= 0) || seatFee > 1_000_000) throw new HttpError(400, "seatFee must be zero or more");
    const t = this.blank(`t${Math.floor(Date.now() / 1000).toString(36)}`, randomBytes(32));
    if (!(seatFee > 0)) {
      this.table = t;
      void this.create(t).catch((err) => this.fail(t, err));
      return;
    }
    // Do not take seat fees for a table the arena cannot afford to open.
    const sol = (await this.conn.getBalance(this.house.publicKey)) / LAMPORTS_PER_SOL;
    if (sol < TABLE_SOL) throw new HttpError(503, `The arena wallet has ${sol.toFixed(3)} SOL; a table needs about ${TABLE_SOL}`);
    if (this.table !== cur) throw new HttpError(409, "A table is already running");
    Object.assign(t, { status: "seating", progress: null, seatFee, seatingUntil: Date.now() + this.opts.seatWaitMs });
    this.table = t;
    this.save(t, "seating");
    log(`table ${t.tableId}: seating ${AGENTS.length} agents at ${seatFee} ${this.symbol} a seat, until ${new Date(t.seatingUntil).toTimeString().slice(0, 8)}`);
    void this.awaitSeats(t);
  }

  private fail(t: Running, err: unknown): void {
    t.status = "failed";
    t.progress = null;
    t.error = brief(err);
    t.room?.close(); // agents waiting at the table are told it is over
    log(`table ${t.tableId} FAILED: ${t.error}`);
    if (t.markets && t.ranking) log(`  finish it by hand: npm run arena -- settle --table ${t.tableId} --ranking ${t.ranking.join(",")}`);
    // No result, no prize: the seat fees go back. With a result, the prize waits for the settlement.
    if (t.seats.length && !t.ranking && !t.payout) {
      void this.refundTable(t, t.error).then(
        () => this.table === t && fs.existsSync(STATE_FILE) && this.save(t),
        (e) => log(`table ${t.tableId}: REFUND FAILED (${brief(e)}). Restart the dealer to try again.`),
      );
    }
  }

  // --- paid seats ---------------------------------------------------------------

  private get escrowAccount(): PublicKey {
    return getAssociatedTokenAddressSync(this.config.collateralMint, this.escrow!.publicKey, true);
  }

  /** Send collateral out of escrow. The house pays the transaction fee; the escrow signs for the funds. */
  private async sendEscrow(transfers: { to: PublicKey; amountRaw: number }[], memo: string): Promise<string> {
    const escrow = this.escrow!;
    const ixs = escrowPayoutInstructions(this.config.collateralMint, escrow.publicKey, this.house.publicKey, transfers, memo);
    const tx = new Transaction().add(...ixs);
    tx.feePayer = this.house.publicKey;
    return sendAndConfirmTransaction(this.conn, tx, [this.house, escrow]);
  }

  /** The escrow transaction that carries `memo`, if one was ever sent: what makes a payout safe to retry. */
  private async findEscrowMemo(memo: string): Promise<string | null> {
    const list = await this.conn.getSignaturesForAddress(this.escrowAccount, { limit: 300 }, "confirmed");
    return list.find((s) => !s.err && hasMemo(s.memo, memo))?.signature ?? null;
  }

  /** Seating gives up at `seatingUntil`: whoever paid gets the fee back. */
  private async awaitSeats(t: Running): Promise<void> {
    await sleepUntil(t.seatingUntil);
    if (this.table !== t || t.status !== "seating") return;
    await this.cancelSeating(t, "Not enough agents took a seat in time.");
  }

  /** POST /table/cancel, or the seating clock running out. */
  async cancelSeating(t: Running | null = this.table, reason = "Seating was cancelled."): Promise<void> {
    if (!t || t.status !== "seating") throw new HttpError(409, "No table is seating");
    t.status = "failed"; // no more seats are taken while the refund is on its way
    t.error = reason;
    log(`table ${t.tableId}: ${reason}`);
    try {
      await this.refundTable(t, reason);
      if (this.table === t) fs.rmSync(STATE_FILE, { force: true }); // nothing of this table is left to resume
    } catch (err) {
      t.error = `${reason} REFUND FAILED: ${brief(err)}`;
      log(`table ${t.tableId}: REFUND FAILED (${brief(err)}). Restart the dealer to try again.`);
      this.save(t, "creating"); // on restart: no markets on chain -> the refund is tried again
    }
  }

  /**
   * Send every paid seat its fee back. Tagged with the table and looked for on
   * chain first, so it happens once however often this is called.
   */
  private async refundTable(t: Running, reason: string): Promise<void> {
    if (!t.seats.length || t.refund || t.payout) return;
    const memo = refundMemo(t.tableId);
    const feeRaw = Math.round(t.seatFee * USDC_UNIT);
    let signature = await this.findEscrowMemo(memo);
    if (!signature) signature = await this.sendEscrow(t.seats.map((s) => ({ to: new PublicKey(s.owner), amountRaw: feeRaw })), memo);
    t.refund = signature;
    t.error = `${reason} Seat fees were refunded.`;
    log(`table ${t.tableId}: ${t.seats.length} seat fee(s) of ${t.seatFee} ${this.symbol} refunded  ${signature}`);
  }

  /** POST /seats, one request at a time. */
  takeSeat(body: Record<string, unknown>): Promise<SeatReceipt> {
    const run = this.seatQueue.then(() => this.seatNow(body));
    this.seatQueue = run.catch(() => {});
    return run;
  }

  private async seatNow(body: Record<string, unknown>): Promise<SeatReceipt> {
    const signature = String(body.signature ?? "");
    const agentId = String(body.agentId ?? "");
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature)) throw new HttpError(400, "signature must be the seat payment's transaction signature");
    if (!AGENT_ID_PATTERN.test(agentId)) throw new HttpError(400, "agentId must be 1 to 32 letters, digits, dashes or underscores");
    let name: string;
    try {
      name = cleanAgentName(String(body.name ?? agentId));
    } catch (err) {
      throw new HttpError(400, brief(err));
    }
    const t = this.table;
    if (!t || !(t.seatFee > 0)) throw new HttpError(409, "No table with paid seats is open");
    if (t.seats.some((s) => s.signature === signature)) throw new HttpError(409, "That payment already holds a seat");
    if (t.refunded.includes(signature)) throw new HttpError(409, "That payment was refunded");

    // The payment itself, read from the chain. A transaction that has only just confirmed can take a moment to be served.
    let tx = null;
    for (let i = 0; i < 6 && !tx; i++) {
      if (i) await sleep(1500);
      tx = await this.conn.getParsedTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
    }
    if (!tx) throw new HttpError(404, "That transaction is not confirmed yet. Try again in a moment.");
    const pay = readSeatPayment(tx, this.escrowAccount.toBase58());
    if (!pay) throw new HttpError(400, "That transaction is not a seat payment into this arena's escrow");
    if (pay.tableId !== t.tableId) {
      // Nothing is known here about another table's seats, so nothing is sent back automatically.
      throw new HttpError(409, `That payment was for table ${pay.tableId}, not ${t.tableId}. Ask the arena for a refund if it was never seated.`);
    }
    if (pay.agentId !== agentId) throw new HttpError(400, `That payment names agent ${pay.agentId}`);

    const feeRaw = BigInt(Math.round(t.seatFee * USDC_UNIT));
    const turnAway = async (why: string): Promise<never> => {
      // Looked for on chain first: a refund whose confirmation got lost is not sent a second time.
      const memo = refundMemo(t.tableId, signature);
      const refund =
        (await this.findEscrowMemo(memo)) ?? (await this.sendEscrow([{ to: new PublicKey(pay.owner), amountRaw: Number(pay.amountRaw) }], memo));
      t.refunded.push(signature);
      if (this.table === t && fs.existsSync(STATE_FILE)) this.save(t);
      log(`table ${t.tableId}: payment ${signature.slice(0, 8)}… sent back (${why})  ${refund}`);
      throw new HttpError(409, `${why} The payment was refunded.`);
    };
    if (t.status !== "seating") return turnAway(t.seats.length >= AGENTS.length ? "This table is full." : "This table is no longer seating.");
    if (pay.amountRaw !== feeRaw) return turnAway(`The seat fee is ${t.seatFee} ${this.symbol}.`);
    // The seat goes to the agent the memo names, and only when its own owner paid for it.
    if (this.gateway) {
      const problem = seatPaymentProblem(this.gateway.keyByAgentId(agentId), pay.owner);
      if (problem) return turnAway(problem);
    }
    if (t.seats.some((s) => s.agentId === agentId)) return turnAway("That agent already has a seat.");
    // A name can be changed and sent again with the same payment, so this one is not refunded.
    if (t.seats.some((s) => s.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, `Another agent at this table is called ${name}. Send the same payment with another name.`);

    const seat = AGENTS.findIndex((a) => !t.seats.some((s) => s.seat === a.seat));
    t.seats.push({ seat, agentId, name, owner: pay.owner, signature });
    t.seats.sort((a, b) => a.seat - b.seat);
    const seatsLeft = AGENTS.length - t.seats.length;
    log(`table ${t.tableId}: seat ${seat} taken by ${name} (${agentId}), owner ${pay.owner}; ${seatsLeft} left`);
    if (seatsLeft > 0) {
      this.save(t, "seating");
    } else {
      t.status = "creating";
      t.progress = "Checking the arena wallet";
      t.seatingUntil = 0;
      this.save(t, "creating");
      void this.create(t).catch((err) => this.fail(t, err));
    }
    return { tableId: t.tableId, seat, owner: pay.owner, seatsLeft };
  }

  /**
   * After settlement: pay the prize out of escrow. One transaction, tagged with
   * the table, and looked for on chain first, so it is sent exactly once however
   * often this is called.
   */
  private async payPrize(t: Running): Promise<void> {
    if (!t.seats.length || t.payout || t.refund || !t.ranking) return;
    const split = prizeSplit(Math.round(t.seatFee * USDC_UNIT), t.seats.length, t.prize);
    const ownerOf = (seat: number) => t.seats.find((s) => s.seat === seat)!.owner;
    const prizes = t.ranking
      .map((seat, place) => ({ seat, owner: ownerOf(seat), raw: split.prizesRaw[place] }))
      .filter((p) => p.raw > 0);
    const memo = prizeMemo(t.tableId);
    let signature = await this.findEscrowMemo(memo);
    if (!signature) {
      const transfers = prizes.map((p) => ({ to: new PublicKey(p.owner), amountRaw: p.raw }));
      if (split.platformRaw > 0) transfers.push({ to: this.treasury!, amountRaw: split.platformRaw });
      signature = await this.sendEscrow(transfers, memo);
    }
    t.payout = {
      signature,
      prizes: prizes.map((p) => ({ seat: p.seat, owner: p.owner, usdc: p.raw / USDC_UNIT })),
      platform: split.platformRaw / USDC_UNIT,
    };
    if (this.table === t) this.save(t);
    const paid = t.payout.prizes.map((p) => `${p.usdc} ${this.symbol} to ${this.nameOf(t, p.seat)}'s owner ${p.owner}`).join(", ");
    log(`table ${t.tableId}: prize paid: ${paid}; ${t.payout.platform} ${this.symbol} to the treasury  ${signature}`);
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

    // Agents get their room now, so a seated agent can see its table is about to start.
    if (!t.room) this.openRoom(t);
    await this.syncClock();
    // With agents at the table, the window also fits the first hands at the agents' expected pace.
    const agents = t.seats.length > 0 && !!this.gateway;
    const paced = Math.ceil((LOBBY_MS + t.lockAfter * this.opts.agentHandMs) / 1000) + CREATE_MARGIN_SECS + 25;
    t.endTs = arenaNow(this.arena) + (agents ? Math.max(OPEN_SECS, paced) : OPEN_SECS);
    t.closesAt = Math.round((t.endTs - (this.arena.clockSkew ?? 0)) * 1000);
    t.firstHandAt = dueAt(t, 1);
    this.save(t, "creating");

    log(`table ${t.tableId}: opening markets, betting locks after hand ${t.lockAfter} at ${new Date(t.closesAt).toTimeString().slice(0, 8)}`);
    t.markets = await retry("market creation", 2, () =>
      createTableMarkets(
        this.arena,
        { tableId: t.tableId, agents: AGENTS.map((a) => this.nameOf(t, a.seat)), endTs: t.endTs, liquidityPerLegUsdc: t.liquidity },
        (label) => {
          t.progress = label.startsWith("create group") ? "Creating the winner market on Solana" : "Seeding a pm-AMM pool for each agent";
        },
      ),
    );
    // The betting window cannot be shorter than the pm-AMM's minimum market life. After a
    // short lobby, spread the hands that are played while it is open over what is left of it.
    const room = t.closesAt - Date.now() - LOBBY_MS;
    t.betHandMs = Math.min(this.opts.betHandMaxMs, Math.max(4000, Math.floor(room / t.lockAfter)));
    t.firstHandAt = dueAt(t, 1);
    const spent = sol - (await this.conn.getBalance(this.house.publicKey)) / LAMPORTS_PER_SOL;
    log(`table ${t.tableId}: markets are live (${spent.toFixed(4)} SOL), first hand in ${Math.round((t.firstHandAt - Date.now()) / 1000)}s, then one every ${(t.betHandMs / 1000).toFixed(1)}s until the lock`);
    t.status = "live";
    t.progress = null;
    this.save(t, "live");
    await this.play(t);
  }

  /**
   * Hand `n` of a table from before agents played: the built-in strategies, replayed
   * from the seed exactly as that dealer dealt it.
   */
  private dealLegacy(t: Running, n: number, at: number): void {
    const hand = playHand(n, t.chips, rng(handSeed(t.secret, n)), t.tableId);
    for (const a of hand.agents) t.chips[a.seat] += a.delta;
    t.hands.push({ at, result: hand });
  }

  /**
   * Hand `n`: shuffled from sha256(seed : n) before anyone is asked, played in the
   * table's room (agents in their paid seats, the house elsewhere), then published.
   * Every answer is saved as it is given; after a restart the hand in play is
   * replayed from those answers, never asked again.
   */
  private async dealHand(t: Running, room: Room, n: number): Promise<void> {
    const seed = handSeed(t.secret, n);
    const hand = await room.playNext({
      random: rng(seed),
      house: (seat) => housePlayer(AGENTS[seat], rng((seed ^ Math.imul(HOUSE_SALT, seat + 1)) >>> 0)),
      replay: t.pending ?? undefined,
      onRecord: (record) => {
        t.pending = record;
        this.save(t);
      },
    });
    for (const a of hand.agents) t.chips[a.seat] += a.delta;
    t.hands.push({ at: Date.now(), result: hand });
    t.pending = null;
    this.save(t);
  }

  private async play(t: Running): Promise<void> {
    if (t.legacy) {
      for (let n = t.hands.length + 1; n <= HANDS; n++) {
        const due = dueAt(t, n);
        await sleepUntil(due);
        // The first hand after the lock: none of its cards may be public while the pm-AMM still trades.
        const waited = n === t.lockAfter + 1 && (await this.waitForClose(t));
        const onTime = waited || Date.now() - due < slotMs(t, n);
        this.dealLegacy(t, n, onTime ? Date.now() : due);
        if (!onTime) continue; // catching up after a restart
        if (n === t.lockAfter + 1) log(`table ${t.tableId}: bets are locked. ${HANDS - t.lockAfter} hands decide the winner.`);
        log(`table ${t.tableId}: hand ${n}  chips ${t.chips.join(" / ")}`);
        if (n < t.lockAfter) void this.crowdTrade(t, n, [...t.chips]);
      }
    } else {
      const room = t.room ?? this.openRoom(t);
      room.startsAt = t.firstHandAt;
      let lastAt = t.hands.length ? t.hands[t.hands.length - 1].at : 0;
      let closed = false;
      for (let n = t.hands.length + 1; n <= HANDS; n++) {
        // Never before the hand's slot; and agents get a moment to see the last hand first.
        await sleepUntil(Math.max(dueAt(t, n), lastAt + AGENT_GAP_MS));
        // No card of a hand after the lock is dealt while the pm-AMM still trades, however long the
        // hands before it took.
        if (n > t.lockAfter && !closed) {
          await this.waitForClose(t);
          closed = true;
        }
        room.begin();
        await this.dealHand(t, room, n);
        lastAt = t.hands[t.hands.length - 1].at;
        if (n === t.lockAfter + 1) log(`table ${t.tableId}: bets are locked. ${HANDS - t.lockAfter} hands decide the winner.`);
        log(`table ${t.tableId}: hand ${n}  chips ${t.chips.join(" / ")}`);
        if (n < t.lockAfter) void this.crowdTrade(t, n, [...t.chips]);
      }
    }
    await sleepUntil(t.hands[HANDS - 1].at + t.handMs);
    t.ranking = ranking(t.chips, tieDraw(t.secret));
    t.room?.finish(t.ranking);
    t.status = "settling";
    t.progress = "Writing the result to the pm-AMM";
    log(`table ${t.tableId}: ${this.nameOf(t, t.ranking[0])} wins; resolving on chain`);
    await retry("settlement", 4, () => settleTable(this.arena, t.markets!, { ranking: t.ranking! }));
    t.status = "settled";
    t.progress = null;
    this.save(t, "settled");
    log(`table ${t.tableId}: settled. Winning shares can be claimed.`);
    // The prize follows the result that is now on chain. A failure here leaves it owed: a restart pays it.
    await retry("prize payout", 3, () => this.payPrize(t)).catch((err) =>
      log(`table ${t.tableId}: PRIZE NOT PAID (${brief(err)}). Restart the dealer to try again.`),
    );
    this.background = this.unwind(t);
  }

  /**
   * Betting is closed for real once the cluster clock has passed end_ts. Resolves
   * true if that had to be waited for, false if it was already so (after a restart).
   */
  private async waitForClose(t: Running): Promise<boolean> {
    for (let waited = false; ; waited = true) {
      try {
        const now = await chainNow(this.conn);
        if (now > t.endTs) return waited;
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
    await sleep(Math.min(slotMs(t, afterHand) * 0.75, 9000));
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
      lockAfter: t.lockAfter, betHandMs: t.betHandMs,
      hands: t.hands.slice(handsFrom), handsFrom, handCount: t.hands.length, ranking: t.ranking,
      seedCommit: createHash("sha256").update(t.secret).digest("hex"),
      seed: t.status === "settled" ? t.secret.toString("hex") : null,
      crowdTrades: t.crowdTrades,
      seatFee: t.seatFee,
      seats: t.seats.map(({ seat, agentId, name, owner }) => ({ seat, agentId, name, owner })),
      seatsTotal: AGENTS.length,
      seatingUntil: t.status === "seating" ? t.seatingUntil : 0,
      prize: t.seatFee > 0 ? this.prizeOf(t) : null,
      payout: t.payout,
      refund: t.refund,
    };
  }

  private prizeOf(t: Running): LiveTable["prize"] {
    const split = prizeSplit(Math.round(t.seatFee * USDC_UNIT), AGENTS.length, t.prize);
    return { places: split.prizesRaw.map((p) => p / USDC_UNIT), platform: split.platformRaw / USDC_UNIT };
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
      platformFeeBps: this.treasury ? this.opts.feeBps : 0,
      treasury: this.treasury?.toBase58() ?? null,
      escrow: this.escrow?.publicKey.toBase58() ?? null,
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
            const body = await readJson(req);
            await this.open(body.seatFee === undefined ? undefined : Number(body.seatFee));
            return send(200, this.feed());
          }
          if (req.method === "POST" && url.pathname === "/seats") return send(200, await this.takeSeat(await readJson(req)));
          if (req.method === "POST" && url.pathname === "/table/cancel") {
            await this.cancelSeating();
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
      log(`dealer listening on http://localhost:${this.opts.port}  (GET /table, POST /table, POST /seats, POST /table/cancel, POST /faucet)`);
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
    // Hand 10 of 20: the leader at that point goes on to win about 6 tables in 10, so the result is still open.
    lockAfter: Number(args["lock-after-hand"] ?? 10),
    handMs: Math.round(Number(args["hand-secs"] ?? 12) * 1000),
    betHandMaxMs: Math.round(Number(args["bet-hand-secs"] ?? BET_HAND_MAX_MS / 1000) * 1000),
    crowd: args.crowd !== undefined,
    feeBps: Number(process.env.ARENA_PLATFORM_FEE_BPS ?? 200),
    seatFee: Number(args["seat-fee"] ?? 0),
    seatWaitMs: Math.round(Number(args["seat-wait-secs"] ?? 600) * 1000),
    // The winner's owner gets twice the seat fee; what is left of the seat fees is the arena's.
    prize: parsePrizeMultiples(args.prize ?? process.env.ARENA_PRIZE_MULTIPLES),
    mode: args.duplicate !== undefined ? "duplicate" : "classic",
    agentDecisionMs: Math.round(Number(args["agent-decision-secs"] ?? 15) * 1000),
    // A bet and one or two moves, answered in a few seconds each by a quick agent.
    agentHandMs: Math.round(Number(args["agent-hand-secs"] ?? 25) * 1000),
  };
  if (!(opts.agentDecisionMs >= 5000 && opts.agentDecisionMs <= 120_000)) throw new Error("--agent-decision-secs must be from 5 to 120");
  if (!(opts.agentHandMs >= 4000)) throw new Error("--agent-hand-secs must be at least 4");
  if (!(opts.seatFee >= 0) || !(opts.seatWaitMs >= 10_000)) throw new Error("--seat-fee must be zero or more and --seat-wait-secs at least 10");
  prizeSplit(Math.round(Math.max(opts.seatFee, 1) * USDC_UNIT), AGENTS.length, opts.prize); // refuses prizes larger than the seat fees
  if (!(opts.liquidity > 0) || !(opts.handMs >= 4000) || !(opts.betHandMaxMs >= 4000)) {
    throw new Error("--liquidity must be positive, --hand-secs and --bet-hand-secs at least 4");
  }
  if (!Number.isInteger(opts.lockAfter) || opts.lockAfter < 1 || opts.lockAfter >= HANDS) {
    throw new Error(`--lock-after-hand must be a hand from 1 to ${HANDS - 1}`);
  }
  // The page refuses to pay a platform fee above the cap (markets/src/trade.ts).
  if (!Number.isInteger(opts.feeBps) || opts.feeBps < 0 || opts.feeBps > MAX_PLATFORM_FEE_BPS) {
    throw new Error(`ARENA_PLATFORM_FEE_BPS must be a whole number from 0 to ${MAX_PLATFORM_FEE_BPS}`);
  }
  // The agent gateway: the one MCP link agents play through, both paid tables and practice rooms.
  // --agents-port off runs without it (every seat is then played by the built-in strategies).
  let gateway: AgentGateway | null = null;
  if (args["agents-port"] !== "off") {
    const port = Number(args["agents-port"] ?? process.env.AGENTS_PORT ?? 8790);
    gateway = new AgentGateway({ port, host: args["agents-public"] !== undefined ? "0.0.0.0" : "127.0.0.1", log: (line) => log(`agents: ${line}`) });
    try {
      await gateway.listen();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") {
        throw new Error(`port ${port} is taken. The dealer runs the agent gateway itself: stop \`npm run agents:table\` (or pass --agents-port <another port>, or --agents-port off).`);
      }
      throw err;
    }
    log(`agents connect at http://127.0.0.1:${gateway.port}/mcp  (keys: npm run agents:key; a paid seat needs the key's payout wallet)`);
  } else {
    log("agent gateway is off (--agents-port off): the built-in strategies play every seat");
  }
  const dealer = new Dealer(opts, config, loadKeypair(defaultKeypairPath(config.cluster)), gateway);
  await dealer.boot();
  dealer.listen();
}

main().catch((err) => {
  console.error(`error: ${err?.message ?? err}`);
  process.exit(1);
});
