/**
 * The table, as the watch page sees it: seats, cards, the agents' reasoning,
 * live odds and the viewer's own bets. One store drives both the 3D scene and
 * the HUD, from one of two sources:
 *
 *   live   a dealer service is running (markets/scripts/dealer.ts): the game comes
 *          from its feed, and odds, balances and bets are the pm-AMM on Solana.
 *   demo   no dealer: a simulated game with play money on the same pm-AMM curve.
 */
import { fetchFeed, openTable } from "../live/dealer";
import { DEFAULT_PRACTICE_URL, fetchPractice, type PracticeFeed } from "../live/practice";
import type { LiveFeed, LiveTable } from "../live/feed";
import type { LiveMarkets, Receipt } from "../live/markets";
import type { WalletKind } from "../live/wallet";
import { AgentHand, AGENTS, Card, HandResult, handTotal, HANDS_PER_GAME, playHand, ranking, rng, STARTING_CHIPS } from "./blackjack";
import { buy, BuyQuote, FEE, Pool, priceOf, quoteBuy, quoteSell, seedPool, sell, setPrice, touch, winChances } from "./pools";

export type { Receipt } from "../live/markets";

export type Phase = "lobby" | "deal" | "play" | "dealer" | "settle" | "final";
export type Mood = "idle" | "thinking" | "pleased" | "sour" | "bust" | "folded";
export type Tone = "neutral" | "good" | "bad";

export interface SeatView {
  seat: number;
  name: string;
  color: string;
  tagline: string;
  chips: number;
  bet: number;
  cards: Card[];
  total: number | null;
  mood: Mood;
  badge: string | null;
  tone: Tone;
  /** Practice table: who plays this seat, shown over the name plate. */
  player?: { label: string; agent: boolean } | null;
}

export interface OddsView {
  seat: number;
  /** Raw pool price of "this agent wins". */
  price: number;
  /** Win probability normalised across the four pools: what the board shows. */
  prob: number;
  /** Change in probability since this hand was dealt. */
  drift: number;
  /** The viewer's position. */
  shares: number;
  cost: number;
  /** What the position would fetch if cashed out now. */
  value: number;
}

/** The live table's on-chain side. Absent on the demo table. */
export interface LiveView {
  /** "idle": the dealer is up but no table is open. */
  status: "idle" | LiveTable["status"];
  /** What the dealer is doing while a table opens or settles, or what went wrong. */
  message: string | null;
  /** The dealer has stopped answering. Odds and positions still come from the chain. */
  offline: boolean;
  cluster: string;
  /** Name of the collateral, e.g. "tUSDC". */
  symbol: string;
  /** Explorer page of the table's winner market. */
  explorer: string | null;
  account: { kind: WalletKind; label: string; address: string; sol: number } | null;
  /** Extension wallets found in this browser. */
  wallets: { kind: WalletKind; label: string }[];
  /** A wallet action is under way: the text for its button. */
  busy: string | null;
  faucet: boolean;
  /** The result is written to the pm-AMM. */
  resolved: boolean;
  /** Winning shares this wallet can redeem now, and what its claim has paid. */
  claimable: number;
  claimed: number | null;
  /** A table with paid seats that is still waiting for its agents. */
  seating: { taken: number; total: number; fee: number; prize: number; closesIn: number } | null;
  /**
   * The seat prize of a table with paid seats: what the winner's owner takes, who
   * that is once the table is over, and the prize transaction once it is sent.
   */
  prize: { amount: number; owner: string | null; signature: string | null; refunded: boolean } | null;
}

/** A bet as the slip shows it before it is placed. `stake` is everything the bettor pays. */
export interface SlipQuote extends BuyQuote {
  /** The arena's own fee, taken out of the stake (the pool's fee is `fee`). */
  platformFee: number;
}

export interface ArenaState {
  /** Counts tables seen by this page; `tableLabel` is the name to show. */
  tableNo: number;
  tableLabel: string;
  handNo: number;
  phase: Phase;
  seats: SeatView[];
  dealer: { cards: Card[]; holeHidden: boolean; total: number | null };
  caption: { seat: number; text: string } | null;
  odds: OddsView[];
  bettingOpen: boolean;
  /** Hands played while betting is open. After that bets are locked: no betting, no cashing out. */
  lockAfter: number;
  /** Pool fee and arena fee on a bet, in basis points of the stake. */
  poolFeeBps: number;
  platformFeeBps: number;
  /** Seconds until betting locks. */
  closesIn: number;
  /** Seconds until the first hand, while the table is in the lobby. */
  startsIn: number;
  /** The viewer's balance: play money on the demo table, the wallet's collateral on a live one. */
  wallet: number;
  winner: number | null;
  /** Result of the viewer's bets on the table that just finished. */
  payout: { staked: number; paid: number } | null;
  live: LiveView | null;
  /** Practice table: what the lobby is waiting for. */
  practice: { title: string; text: string; command?: string } | null;
  /** Practice table: one log per seat (its bets, moves and reasons as the felt shows them, and its chat). Null elsewhere. */
  agentLogs: AgentLog[] | null;
  /** Practice table: how it deals (classic = each seat its own cards). Null: the duplicate tables. */
  dealMode: "classic" | "duplicate" | null;
}

export interface AgentLogLine {
  id: number;
  kind: "bet" | "move" | "win" | "loss" | "push" | "chat" | "note";
  text: string;
}

export interface AgentLog {
  seat: number;
  status: "thinking" | "waiting" | "house" | "away";
  lines: AgentLogLine[];
}

const MAX_LOG_LINES = 40;

const QUERY = new URLSearchParams(window.location.search);
/** `?demo` keeps the page on the simulated table even when a dealer is running. */
const DEMO_ONLY = QUERY.has("demo");
/** `?practice` follows a practice table played by connected agents (markets: npm run agents:table). */
const PRACTICE_URL = QUERY.has("practice")
  ? QUERY.get("practice") || (import.meta.env.VITE_PRACTICE_URL as string | undefined) || DEFAULT_PRACTICE_URL
  : null;
/** The page stops taking bets this long before the chain does, so a bet is not sent into a closing market. */
const CLOSE_GUARD_MS = 3000;
/** `?speed=4` plays the demo table four times faster: handy for demos and for testing the end of a table. */
const SPEED = Math.min(20, Math.max(0.25, Number(QUERY.get("speed")) || 1));
const LOBBY_MS = 9000 / SPEED;
const SLOT_MS = 11500 / SPEED;
/** The result card stays readable even on a fast table. */
const FINAL_MS = 9500 / Math.min(SPEED, 2);
const SLOT_S = SLOT_MS / 1000;
/** The demo table follows the live one: betting locks after hand 10, and the arena takes 2% of a bet. */
const LOCK_AFTER = 10;
const PLATFORM_FEE_BPS = 200;
const POOL_FEE_BPS = Math.round(FEE * 10_000);
/** The lock comes this long before the first locked hand is dealt. */
const LOCK_LEAD_MS = 3000 / SPEED;
const CLOSE_S = (LOBBY_MS + LOCK_AFTER * SLOT_MS - LOCK_LEAD_MS) / 1000;
const POOL_BUDGET = 400;
const START_WALLET = 100;
/** Typical chips won or lost per hand, by play style: bigger stakes swing more. */
const SWING = [62, 26, 118, 54];

interface Token {
  cancelled: boolean;
}
class Cancelled extends Error {}

const now = () => performance.now();

function freshSeats(): SeatView[] {
  return AGENTS.map((a) => ({
    seat: a.seat, name: a.name, color: a.color, tagline: a.tagline,
    chips: STARTING_CHIPS, bet: 0, cards: [], total: null, mood: "idle", badge: null, tone: "neutral",
  }));
}

class ArenaStore {
  private listeners = new Set<() => void>();
  private token: Token | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private pools: Pool[] = [];
  private positions = AGENTS.map(() => ({ shares: 0, cost: 0 }));
  private baseline = AGENTS.map(() => 0.25);
  private random = rng(1);
  private slotStart = 0;
  private lobbyEnd = 0;
  private tableNo = 41;
  private wallet = START_WALLET;
  /** Live mode: the chain side, the table the dealer is running, and the dealer's clock minus ours (ms). */
  private markets: LiveMarkets | null = null;
  private feedTable: LiveTable | null = null;
  private dealerClock = 0;
  private misses = 0;
  private walletChoices: LiveView["wallets"] = [];
  private findWallets: () => LiveView["wallets"] = () => [];

  private state: ArenaState = {
    tableNo: 41, tableLabel: "41", handNo: 0, phase: "lobby", seats: freshSeats(),
    dealer: { cards: [], holeHidden: true, total: null }, caption: null,
    odds: AGENTS.map((a) => ({ seat: a.seat, price: 0.25, prob: 0.25, drift: 0, shares: 0, cost: 0, value: 0 })),
    bettingOpen: true, lockAfter: LOCK_AFTER, poolFeeBps: POOL_FEE_BPS, platformFeeBps: PLATFORM_FEE_BPS,
    closesIn: Math.round(CLOSE_S), startsIn: Math.round(LOBBY_MS / 1000), wallet: START_WALLET,
    winner: null, payout: null, live: null, practice: null, agentLogs: null, dealMode: null,
  };

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getState = () => this.state;

  private set(patch: Partial<ArenaState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  private seats(update: (s: SeatView) => Partial<SeatView> | null) {
    this.set({ seats: this.state.seats.map((s) => ({ ...s, ...(update(s) ?? {}) })) });
  }

  // --- clock ------------------------------------------------------------------

  /** Seconds until the demo table locks: the end of hand LOCK_AFTER's slot, less the lead. */
  private remaining(): number {
    const { phase, handNo } = this.state;
    const lead = LOCK_LEAD_MS / 1000;
    if (phase === "lobby") return Math.max(0, (this.lobbyEnd - now()) / 1000) + LOCK_AFTER * SLOT_S - lead;
    if (phase === "final" || handNo > LOCK_AFTER) return 0;
    return Math.max(0, (LOCK_AFTER - handNo) * SLOT_S + (this.slotStart + SLOT_MS - now()) / 1000 - lead);
  }

  private sleep(ms: number, token: Token): Promise<void> {
    return new Promise((resolve, reject) =>
      setTimeout(() => (token.cancelled ? reject(new Cancelled()) : resolve()), ms),
    );
  }

  /** A pause inside a hand. `pace` stretches or squeezes the hand to fit its slot. */
  private beat(ms: number, token: Token, pace: number): Promise<void> {
    return this.sleep(ms * pace, token);
  }

  // --- odds -------------------------------------------------------------------

  private syncPools() {
    if (!this.state.bettingOpen) return;
    const rem = this.remaining();
    for (const p of this.pools) touch(p, rem);
  }

  private oddsView(): OddsView[] {
    const { winner, bettingOpen } = this.state;
    const live = this.markets;
    if (live) {
      // Once the last hand is over the result is known, whatever the closed pools still say.
      return AGENTS.map((a, i) => {
        const v = live.view(i);
        const prob = winner !== null ? (i === winner ? 1 : 0) : v.prob;
        const value = winner !== null ? (i === winner ? v.shares : 0) : v.value;
        return { seat: a.seat, price: winner !== null ? prob : v.price, prob, drift: prob - this.baseline[i], shares: v.shares, cost: v.cost, value };
      });
    }
    const prices = winner !== null ? AGENTS.map((a) => (a.seat === winner ? 1 : 0)) : this.pools.map(priceOf);
    const sum = prices.reduce((a, b) => a + b, 0) || 1;
    return AGENTS.map((a, i) => {
      const pos = this.positions[i];
      const prob = prices[i] / sum;
      const value = winner !== null ? (i === winner ? pos.shares : 0) : pos.shares > 0 && bettingOpen ? quoteSell(this.pools[i], pos.shares) : pos.shares * prices[i];
      return { seat: a.seat, price: prices[i], prob, drift: prob - this.baseline[i], shares: pos.shares, cost: pos.cost, value };
    });
  }

  private publishOdds() {
    const startsIn = this.state.phase === "lobby" ? Math.ceil(Math.max(0, (this.lobbyEnd - now()) / 1000)) : 0;
    this.set({ odds: this.oddsView(), wallet: this.wallet, closesIn: Math.ceil(this.remaining()), startsIn });
  }

  /** The rest of the market reacting to the chip counts after a hand. */
  private reprice(chips: number[], handsLeft: number) {
    if (!this.state.bettingOpen) return;
    this.syncPools();
    const target = winChances(chips, handsLeft, SWING, this.random);
    const pull = 0.55 + 0.4 * (1 - handsLeft / HANDS_PER_GAME);
    this.pools.forEach((p, i) => {
      const cur = priceOf(p);
      setPrice(p, cur + (target[i] - cur) * pull + (this.random() - 0.5) * 0.012);
    });
  }

  private tick = () => {
    if (this.markets) return this.publishLive();
    const { bettingOpen, phase } = this.state;
    if (bettingOpen && phase !== "lobby" && this.random() < 0.35) {
      // Background trading: a small order on a random agent.
      this.syncPools();
      const p = this.pools[Math.floor(this.random() * this.pools.length)];
      setPrice(p, priceOf(p) + (this.random() - 0.5) * 0.014);
    }
    this.publishOdds();
  };

  // --- viewer actions -----------------------------------------------------------

  quote(seat: number, stake: number): SlipQuote | null {
    if (!this.state.bettingOpen || !(stake > 0)) return null;
    if (this.markets) return this.markets.quote(seat, stake);
    if (!this.pools[seat]) return null;
    const copy = { ...this.pools[seat] };
    touch(copy, this.remaining());
    const platformFee = (stake * PLATFORM_FEE_BPS) / 10_000;
    const q = quoteBuy(copy, stake - platformFee);
    return { ...q, stake, platformFee, avgPrice: q.shares > 0 ? stake / q.shares : 0 };
  }

  async bet(seat: number, stake: number): Promise<Receipt> {
    if (!this.state.bettingOpen) return { ok: false, message: "Bets are locked for this table" };
    if (!(stake > 0)) return { ok: false, message: "Enter a stake" };
    if (this.markets) return this.markets.bet(seat, stake);
    if (stake > this.wallet + 1e-9) return { ok: false, message: "Not enough balance" };
    this.syncPools();
    // The arena's fee comes out of the stake; the rest goes to the pool.
    const q = buy(this.pools[seat], stake - (stake * PLATFORM_FEE_BPS) / 10_000);
    this.wallet -= stake;
    this.positions[seat].shares += q.shares;
    this.positions[seat].cost += stake;
    this.publishOdds();
    return { ok: true, message: `${q.shares.toFixed(2)} shares of ${AGENTS[seat].name} at ${((stake / q.shares) * 100).toFixed(1)}¢` };
  }

  async cashOut(seat: number): Promise<Receipt> {
    if (!this.state.bettingOpen) return { ok: false, message: "Bets are locked: positions settle at the end" };
    if (this.markets) return this.markets.cashOut(seat);
    const pos = this.positions[seat];
    if (pos.shares <= 0) return { ok: false, message: "No position to cash out" };
    this.syncPools();
    const got = sell(this.pools[seat], pos.shares);
    this.wallet += got;
    this.positions[seat] = { shares: 0, cost: 0 };
    this.publishOdds();
    return { ok: true, message: `Cashed out ${AGENTS[seat].name} for ${got.toFixed(2)}` };
  }

  // --- live table only: wallet, test funds, claim, next table -----------------------

  private readonly offline: Receipt = { ok: false, message: "No live table: this is the demo" };

  async connect(kind: WalletKind): Promise<Receipt> {
    return this.markets ? this.markets.connect(kind) : this.offline;
  }

  async disconnect(): Promise<void> {
    await this.markets?.disconnect();
  }

  async faucet(): Promise<Receipt> {
    return this.markets ? this.markets.faucet() : this.offline;
  }

  /** Redeem winning shares once the table is settled on chain. */
  async claim(): Promise<Receipt> {
    return this.markets ? this.markets.claim() : this.offline;
  }

  /** Ask the dealer for a new table. Its markets take about half a minute to open. */
  async openTable(): Promise<Receipt> {
    if (!this.markets) return this.offline;
    try {
      await openTable();
      return { ok: true, message: "Opening a new table" };
    } catch (err) {
      return { ok: false, message: String((err as Error)?.message ?? err) };
    }
  }

  // --- game loop ------------------------------------------------------------------

  start() {
    this.stop();
    const token: Token = { cancelled: false };
    this.token = token;
    this.timer = setInterval(this.tick, 900);
    void (async () => {
      try {
        while (!token.cancelled) {
          if (PRACTICE_URL) {
            await this.followPractice(token, PRACTICE_URL);
            continue;
          }
          // A dealer that answers means there is a live table to follow. Otherwise
          // play one demo table, then look for the dealer again.
          const feed = DEMO_ONLY ? null : await fetchFeed(undefined, 0, 1500).catch(() => null);
          if (token.cancelled) return;
          if (feed) {
            try {
              await this.followLive(token, feed);
            } catch (err) {
              if (err instanceof Cancelled) throw err;
              console.error("live table unavailable, showing the demo", err);
              this.markets?.closeTable();
              this.markets = null;
              this.feedTable = null;
              this.set({ live: null });
            }
          }
          await this.playTable(token);
        }
      } catch (err) {
        if (!(err instanceof Cancelled)) throw err;
      }
    })();
  }

  stop() {
    if (this.token) this.token.cancelled = true;
    this.token = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.markets?.closeTable();
    this.markets = null;
    this.feedTable = null;
  }

  /** A fresh play-money table: pools, positions, seats, lobby. */
  private newDemoTable(label?: string, lobbyMs = LOBBY_MS) {
    this.tableNo += 1;
    this.random = rng(this.tableNo * 7919 + 17);
    this.pools = AGENTS.map(() => seedPool(POOL_BUDGET, 0.25, CLOSE_S));
    this.positions = AGENTS.map(() => ({ shares: 0, cost: 0 }));
    this.baseline = AGENTS.map(() => 0.25);
    if (this.wallet < 5) this.wallet = START_WALLET; // play money: refill a busted viewer
    this.lobbyEnd = now() + lobbyMs;
    this.state = { ...this.state, winner: null, bettingOpen: true };
    this.set({
      lockAfter: LOCK_AFTER, poolFeeBps: POOL_FEE_BPS, platformFeeBps: PLATFORM_FEE_BPS,
      tableNo: this.tableNo, tableLabel: label ?? String(this.tableNo), handNo: 0, phase: "lobby", seats: freshSeats(),
      dealer: { cards: [], holeHidden: true, total: null }, caption: null,
      payout: null, odds: this.oddsView(), wallet: this.wallet, closesIn: Math.ceil(this.remaining()),
      startsIn: Math.ceil(lobbyMs / 1000),
    });
  }

  private async playTable(token: Token) {
    this.newDemoTable();
    const chips = AGENTS.map(() => STARTING_CHIPS);
    await this.sleep(LOBBY_MS, token);

    for (let handNo = 1; handNo <= HANDS_PER_GAME; handNo++) {
      this.slotStart = now();
      const hand = playHand(handNo, chips, this.random, `t${this.tableNo}`);
      this.baseline = this.oddsView().map((o) => o.prob);

      await this.showHand(hand, chips, token, 1 / SPEED);
      // The market reprices on the new chip counts.
      this.reprice(chips, HANDS_PER_GAME - handNo);
      this.publishOdds();
      const rest = Math.max(2000 / SPEED, this.slotStart + SLOT_MS - now());
      if (handNo !== LOCK_AFTER) {
        await this.sleep(rest, token);
        continue;
      }
      // Bets lock before any card of the next hand is visible; the odds freeze where they are.
      await this.sleep(Math.max(0, rest - LOCK_LEAD_MS), token);
      this.syncPools();
      this.set({ bettingOpen: false });
      this.publishOdds();
      await this.sleep(Math.min(rest, LOCK_LEAD_MS), token);
    }

    await this.finishDemo(chips, token);
  }

  /** Final of a play-money table: most chips wins; winning shares pay 1 each. */
  private async finishDemo(chips: number[], token: Token) {
    const winner = ranking(chips)[0];
    const staked = this.positions.reduce((acc, p) => acc + p.cost, 0);
    const paid = this.positions[winner].shares;
    this.wallet += paid;
    this.state = { ...this.state, winner };
    this.set({
      phase: "final", caption: null,
      seats: this.state.seats.map((s) => ({
        ...s, cards: [], total: null, bet: 0,
        mood: s.seat === winner ? "pleased" : "sour",
        badge: s.seat === winner ? "WINNER" : null, tone: s.seat === winner ? "good" : "neutral",
      })),
      dealer: { cards: [], holeHidden: true, total: null },
      payout: staked > 0 ? { staked, paid } : null,
      odds: this.oddsView(), wallet: this.wallet, closesIn: 0,
    });
    await this.sleep(FINAL_MS, token);
  }

  // --- practice table ------------------------------------------------------------------

  private logId = 0;
  private chatSeen = 0;

  /** Append lines to seats' logs (practice table only). */
  private log(lines: { seat: number; kind: AgentLogLine["kind"]; text: string }[]) {
    const logs = this.state.agentLogs;
    if (!logs || lines.length === 0) return;
    this.set({
      agentLogs: logs.map((l) => {
        const mine = lines.filter((x) => x.seat === l.seat).map((x) => ({ id: ++this.logId, kind: x.kind, text: x.text }));
        return mine.length ? { ...l, lines: [...l.lines, ...mine].slice(-MAX_LOG_LINES) } : l;
      }),
    });
  }

  /** Live part of the logs: who is deciding now, who is away, and new chat lines. */
  private logFeed(feed: PracticeFeed) {
    const logs = this.state.agentLogs;
    if (!logs) return;
    const fresh = (feed.chat ?? []).filter((c) => c.n > this.chatSeen && c.seat !== null);
    if (feed.chat?.length) this.chatSeen = Math.max(this.chatSeen, feed.chat[feed.chat.length - 1].n);
    const status = (seat: number): AgentLog["status"] => {
      const s = feed.seats[seat];
      if (!s?.agent) return "house";
      if (!s.connected) return "away";
      return s.thinking ? "thinking" : "waiting";
    };
    if (logs.some((l) => l.status !== status(l.seat))) this.set({ agentLogs: logs.map((l) => ({ ...l, status: status(l.seat) })) });
    this.log(fresh.map((c) => ({ seat: c.seat!, kind: "chat" as const, text: `“${c.text}”` })));
  }

  /** Keep the live part of the logs fresh while the felt plays a hand (the hand loop fetches only between hands). */
  private async pollLogs(token: Token, base: string, until: () => boolean) {
    while (!token.cancelled && !until()) {
      const feed = await fetchPractice(base).catch(() => null);
      if (feed) this.logFeed(feed);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  /** Id of the last practice table this page showed to the end, so it is not shown again. */
  private practiceDone: string | null = null;

  /**
   * Follow a practice table: connected agents play it, this page shows each
   * finished hand as it arrives and runs play-money odds on it.
   */
  private async followPractice(token: Token, base: string) {
    this.newDemoTable("PRACTICE", 0);
    this.chatSeen = 0;
    this.set({ agentLogs: AGENTS.map((a) => ({ seat: a.seat, status: "house" as const, lines: [] })) });
    let feed: PracticeFeed | null = null;
    let done = false;
    void this.pollLogs(token, base, () => done);
    // Lobby: wait for a table that is being played, and say what it is waiting for.
    for (;;) {
      feed = await fetchPractice(base).catch(() => null);
      if (feed && feed.status === "playing" && feed.tableId !== this.practiceDone) break;
      if (feed && feed.status === "finished" && feed.tableId !== this.practiceDone && feed.hands.length > 0) break;
      if (!feed) {
        this.set({
          practice: { title: "No Table", text: `No practice table is running at ${base}. Start one in a terminal:`, command: "cd markets && npm run agents:table" },
          seats: this.state.seats.map((s) => ({ ...s, tagline: "waiting for a table", player: null })),
        });
      } else {
        const joined = feed.seats.filter((s) => s.agent).map((s) => (s.agentName ? `${s.agentName} (${s.name})` : s.name));
        const room = feed.room ?? feed.tableId ?? "";
        const text = feed.status === "finished"
          ? "The last table is over. Waiting for the next one to start."
          : joined.length > 0
            ? `Room ${room}: ${joined.join(", ")} seated. It starts when every seat has an agent or the lobby time runs out; empty seats are played by the house.`
            : `Room ${room} is open. No agent seated yet: give an agent its arena link (make one with the command below), or run the example agent.`;
        this.logFeed(feed);
        this.set({
          practice: { title: "Lobby", text, command: joined.length === 0 && feed.status !== "finished" ? 'cd markets && npm run agents:key -- --name "My Agent"' : undefined },
          seats: this.state.seats.map((s) => {
            const seat = feed!.seats[s.seat];
            const on = !!seat?.agent;
            // A seated agent's own name replaces the mascot's (Alpha, Beta, ...).
            return { ...s, name: seat?.agentName ?? AGENTS[s.seat].name, tagline: on ? "AI agent seated" : "empty: house bot", player: { label: on ? `🤖 ${seat?.agentName ?? "agent"}` : "empty seat", agent: on } };
          }),
        });
      }
      await this.sleep(1000, token);
    }
    this.set({ practice: null, dealMode: feed.mode ?? "duplicate" });
    const label = (feed.tableId ?? "practice").toUpperCase();
    // Each seat's plate says who is playing it.
    const seats = this.state.seats.map((s) => {
      const seat = feed!.seats[s.seat];
      const agent = !!seat?.agent;
      return { ...s, name: seat?.agentName ?? AGENTS[s.seat].name, tagline: agent ? "AI agent" : "house bot", player: { label: agent ? `🤖 ${seat?.agentName ?? "AI agent"}` : "house bot", agent } };
    });
    this.set({ tableLabel: label, seats });

    const chips = AGENTS.map(() => STARTING_CHIPS);
    const total = feed.handsTotal;
    // Opened mid-table: take the hands already played without the show.
    let seen = 0;
    for (const hand of feed.hands.slice(0, -1)) {
      this.skipHand(hand, chips, false);
      seen++;
    }
    for (;;) {
      if (seen < feed.hands.length) {
        const hand = feed.hands[seen++];
        this.slotStart = now();
        if (hand.handNo >= total) {
          // Betting closes before the final hand's cards are visible.
          this.syncPools();
          this.set({ bettingOpen: false });
        }
        this.baseline = this.oddsView().map((o) => o.prob);
        await this.showHand(hand, chips, token, 1);
        this.reprice(chips, total - hand.handNo);
        this.publishOdds();
        continue;
      }
      if (feed.status === "finished" || seen >= total) break;
      await this.sleep(700, token);
      const next = await fetchPractice(base).catch(() => null);
      if (next && next.tableId !== feed.tableId) break; // a new table began: finish this one here
      if (next) feed = next;
    }
    this.practiceDone = feed.tableId;
    done = true;
    const w = ranking(chips)[0];
    this.log(AGENTS.map((a) => ({ seat: a.seat, kind: a.seat === w ? ("win" as const) : ("note" as const), text: a.seat === w ? `WINS the table with ${chips[a.seat]} chips` : `finished with ${chips[a.seat]} chips` })));
    await this.finishDemo(chips, token);
  }

  // --- a hand on the felt (both sources) ------------------------------------------------

  /** Show one hand beat by beat: deal, each agent's moves, the dealer, the result. Updates `chips`. */
  private async showHand(hand: HandResult, chips: number[], token: Token, pace: number) {
    const handNo = hand.handNo;
    // Deal: the same two cards to every agent.
    this.set({
      handNo, phase: "deal", caption: null,
      dealer: { cards: [hand.dealerUp, hand.dealerHole], holeHidden: true, total: hand.dealerUp.value },
      seats: this.state.seats.map((s) => {
        // A seat with no chips left is out: it gets no cards.
        if (hand.agents[s.seat].bet === 0) return { ...s, bet: 0, cards: [], total: null, mood: "folded" as Mood, badge: "OUT", tone: "bad" as Tone };
        // Each seat's own first two cards (in a duplicate hand they are the same for everyone).
        const start = hand.agents[s.seat].cards.slice(0, 2);
        const t = handTotal(start).total;
        return {
          ...s, bet: hand.agents[s.seat].bet, cards: [...start], total: t,
          mood: "idle" as Mood, badge: t === 21 ? "BLACKJACK" : null,
          tone: (t === 21 ? "good" : "neutral") as Tone,
        };
      }),
    });
    this.log(hand.agents.filter((a) => a.bet > 0).map((a) => ({ seat: a.seat, kind: "bet" as const, text: `Hand ${handNo} · bets ${a.bet} · ${a.cards.slice(0, 2).map((c) => c.rank + c.suit).join(" ")} vs ${hand.dealerUp.rank}${hand.dealerUp.suit}` })));
    await this.beat(1900, token, pace);

    // Play: agents act in rounds; one agent's reasoning is shown per round.
    const rounds = Math.max(...hand.agents.map((a) => a.steps.length));
    for (let r = 0; r < rounds; r++) {
      const acting = hand.agents.filter((a) => a.steps[r] && a.bet > 0);
      if (acting.length === 0) continue;
      const featured = acting.find((a) => a.seat === (handNo + r) % AGENTS.length) ?? acting[0];
      this.set({
        phase: "play",
        caption: { seat: featured.seat, text: featured.steps[r].why },
        seats: this.state.seats.map((s) => (hand.agents[s.seat].steps[r] && hand.agents[s.seat].bet > 0 ? { ...s, mood: "thinking", badge: null } : s)),
      });
      await this.beat(1500, token, pace);
      this.log(acting.map((a) => {
        const st = a.steps[r];
        return { seat: a.seat, kind: "move" as const, text: `${st.move.toUpperCase()}${st.card ? ` ${st.card.rank}${st.card.suit}` : ""} → ${st.totalAfter}${st.why ? ` · ${st.why}` : ""}` };
      }));
      this.seats((s) => {
        const step = hand.agents[s.seat].steps[r];
        if (!step || hand.agents[s.seat].bet === 0) return null;
        const bust = step.totalAfter > 21;
        return {
          cards: step.card ? [...s.cards, step.card] : s.cards,
          total: step.totalAfter,
          bet: step.move === "double" ? hand.agents[s.seat].bet : s.bet,
          badge: bust ? "BUST" : step.move.toUpperCase(),
          tone: bust || step.move === "surrender" ? "bad" : "neutral",
          mood: bust ? "bust" : step.move === "surrender" ? "folded" : "idle",
        };
      });
      await this.beat(850, token, pace);
    }

    // Dealer: turn the hole card, then draw to 17.
    const shown = [hand.dealerUp, hand.dealerHole];
    this.set({ phase: "dealer", caption: null, dealer: { cards: [...shown], holeHidden: false, total: handTotal(shown).total } });
    await this.beat(900, token, pace);
    for (const card of hand.dealerDraws) {
      shown.push(card);
      this.set({ dealer: { cards: [...shown], holeHidden: false, total: handTotal(shown).total } });
      await this.beat(700, token, pace);
    }

    // Settle the hand.
    hand.agents.forEach((a) => (chips[a.seat] += a.delta));
    this.log(hand.agents.filter((a) => a.bet > 0).map((a) => ({
      seat: a.seat,
      kind: a.delta > 0 ? ("win" as const) : a.delta < 0 ? ("loss" as const) : ("push" as const),
      text: `${a.outcome} ${a.delta > 0 ? "+" : ""}${a.delta} → ${chips[a.seat]} chips`,
    })));
    this.seats((s) => (hand.agents[s.seat].bet === 0 ? null : settleBadge(hand.agents[s.seat], chips[s.seat])));
    this.set({ phase: "settle" });
  }

  /** A hand this page missed (it opened mid-table): take its result without the show. */
  private skipHand(hand: HandResult, chips: number[], onFelt: boolean) {
    hand.agents.forEach((a) => (chips[a.seat] += a.delta));
    if (!onFelt) {
      this.set({ handNo: hand.handNo, seats: this.state.seats.map((s) => ({ ...s, chips: chips[s.seat] })) });
      return;
    }
    // The hand still on the table: lay it out as it ended.
    const dealer = [hand.dealerUp, hand.dealerHole, ...hand.dealerDraws];
    this.set({
      handNo: hand.handNo, phase: "settle", caption: null,
      dealer: { cards: dealer, holeHidden: false, total: hand.dealerTotal },
      seats: this.state.seats.map((s) => {
        const a = hand.agents[s.seat];
        if (a.bet === 0) return { ...s, bet: 0, cards: [], total: null, chips: chips[s.seat], mood: "folded" as Mood, badge: "OUT", tone: "bad" as Tone };
        return { ...s, bet: a.bet, cards: [...a.cards], total: a.total, ...settleBadge(a, chips[s.seat]) };
      }),
    });
  }

  /** `order` is the dealer's ranking: it settles a tie on chips, which this page cannot. */
  private crown(chips: number[], order?: number[] | null) {
    const winner = order?.[0] ?? ranking(chips)[0];
    this.state = { ...this.state, winner };
    this.set({
      phase: "final", caption: null, bettingOpen: false, closesIn: 0,
      seats: this.state.seats.map((s) => ({
        ...s, cards: [], total: null, bet: 0,
        mood: s.seat === winner ? "pleased" : "sour",
        badge: s.seat === winner ? "WINNER" : null, tone: s.seat === winner ? "good" : "neutral",
      })),
      dealer: { cards: [], holeHidden: true, total: null },
    });
  }

  // --- live table ---------------------------------------------------------------------

  private dealerNow(): number {
    return Date.now() + this.dealerClock;
  }

  /**
   * Follow the dealer's table: its hands arrive on a fixed schedule and are shown
   * as they come; everything about money is read from the chain by `LiveMarkets`.
   */
  private async followLive(token: Token, first: LiveFeed) {
    // The Solana libraries are only downloaded when there is a live table to follow.
    const { LiveMarkets: Markets, installedWallets, WALLET_LABEL } = await import("../live/markets");
    if (token.cancelled) throw new Cancelled();
    const markets = new Markets(() => this.publishLive());
    this.markets = markets;
    this.findWallets = () => installedWallets().map((kind) => ({ kind, label: WALLET_LABEL[kind] }));
    this.walletChoices = this.findWallets();
    markets.bind(first.config);
    void markets.restore();

    let feed = first;
    let fresh = true;
    let chips = AGENTS.map(() => STARTING_CHIPS);
    let seen = 0; // hands taken from the feed so far
    let watchedLast = false;
    this.feedTable = null;
    this.beginLiveTable(null);

    for (;;) {
      if (token.cancelled) throw new Cancelled();
      const t = feed.table;
      if (fresh) {
        this.dealerClock = feed.now - Date.now();
        markets.bind(feed.config);
        if ((t?.tableId ?? null) !== (this.feedTable?.tableId ?? null)) {
          // Another table (or none): clear the felt.
          markets.closeTable();
          chips = AGENTS.map(() => STARTING_CHIPS);
          seen = 0;
          watchedLast = false;
          this.beginLiveTable(t);
        }
        this.feedTable = t;
        // At a table with paid seats the agents carry their own names, and a
        // seat nobody has paid for yet is shown as open.
        const open = t?.status === "seating";
        const labels = AGENTS.map((a) => {
          const taken = t?.seats?.find((s) => s.seat === a.seat);
          if (taken) return { name: taken.name, tagline: a.tagline };
          return open ? { name: "Open Seat", tagline: "waiting for an agent" } : { name: a.name, tagline: a.tagline };
        });
        if (labels.some((l, i) => l.name !== this.state.seats[i].name || l.tagline !== this.state.seats[i].tagline)) {
          this.seats((s) => labels[s.seat]);
        }
      }
      if (t && fresh) {
        if (t.closesAt) markets.setClock(t.endTs - (t.closesAt - this.dealerClock) / 1000);
        if (t.status !== "seating" && t.status !== "creating" && t.status !== "failed") void markets.openTable(t.tableId);
        while (seen < t.handCount) {
          const hand = t.hands[seen - t.handsFrom];
          if (!hand) break;
          const newest = seen === t.handCount - 1;
          const left = t.handMs - (this.dealerNow() - hand.at);
          if (newest && left > t.handMs * 0.4) {
            this.baseline = this.oddsView().map((o) => o.prob);
            this.publishLive();
            await this.showHand(hand.result, chips, token, handPace(hand.result, left));
            watchedLast = hand.result.handNo === HANDS_PER_GAME;
          } else {
            this.skipHand(hand.result, chips, newest);
          }
          seen++;
        }
        // The table is over when its last hand has been watched to the end, or the dealer says so.
        // A tie on chips at the top waits for the dealer, who breaks it with a draw from the deck seed.
        const order = ranking(chips);
        const level = chips[order[0]] === chips[order[1]];
        if (seen >= HANDS_PER_GAME && this.state.phase !== "final" && (t.ranking || (watchedLast && !level))) this.crown(chips, t.ranking);
      }
      this.publishLive();
      await this.sleep(700, token);
      try {
        feed = await fetchFeed(this.feedTable?.tableId, seen);
        fresh = true;
        this.misses = 0;
      } catch {
        fresh = false;
        this.misses += 1;
      }
    }
  }

  private beginLiveTable(t: LiveTable | null) {
    this.tableNo += 1;
    this.baseline = AGENTS.map(() => 0.25);
    this.state = { ...this.state, winner: null };
    this.set({
      tableNo: this.tableNo, tableLabel: t ? t.tableId.toUpperCase() : "—", handNo: 0, phase: "lobby", seats: freshSeats(),
      dealer: { cards: [], holeHidden: true, total: null }, caption: null, payout: null, bettingOpen: false,
    });
  }

  /** Everything the HUD shows about money and the wallet, rebuilt from the chain side. */
  private publishLive() {
    const markets = this.markets;
    const config = markets?.config;
    if (!markets || !config) return;
    const t = this.feedTable;
    const { winner, handNo } = this.state;
    const now = this.dealerNow();
    const playing = t !== null && t.status === "live";
    // A dealer from before the early lock sends no `lockAfter`: its tables lock before the final hand.
    const lockAfter = t?.lockAfter ?? HANDS_PER_GAME - 1;
    const bettingOpen = playing && markets.odds !== null && winner === null && handNo <= lockAfter && now < t.closesAt - CLOSE_GUARD_MS;
    const odds = this.oddsView();
    const staked = odds.reduce((acc, o) => acc + o.cost, 0);
    const paid = winner === null ? 0 : (markets.claimed ?? markets.sharesOf(winner));
    const wallet = markets.wallet;
    if (!wallet) {
      // An extension wallet can announce itself after the page has loaded.
      const found = this.findWallets();
      if (found.length !== this.walletChoices.length) this.walletChoices = found;
    }
    this.set({
      odds, bettingOpen, wallet: markets.balance,
      lockAfter, poolFeeBps: POOL_FEE_BPS, platformFeeBps: markets.fee?.bps ?? 0,
      closesIn: playing ? Math.max(0, Math.ceil((t.closesAt - now) / 1000)) : 0,
      startsIn: playing ? Math.max(0, Math.ceil((t.firstHandAt - now) / 1000)) : 0,
      payout: winner !== null && (staked > 0 || paid > 0) ? { staked, paid } : null,
      live: {
        status: t ? t.status : "idle",
        message: t ? (t.error ?? t.progress) : null,
        offline: this.misses > 6,
        cluster: config.cluster,
        symbol: config.collateralSymbol,
        explorer: markets.explorer,
        account: wallet ? { kind: wallet.kind, label: wallet.label, address: wallet.publicKey.toBase58(), sol: markets.sol } : null,
        wallets: this.walletChoices,
        busy: markets.busy,
        faucet: config.faucet,
        resolved: markets.resolved,
        claimable: winner !== null && markets.resolved ? markets.sharesOf(winner) : 0,
        claimed: markets.claimed,
        seating: t && t.status === "seating"
          ? { taken: t.seats.length, total: t.seatsTotal, fee: t.seatFee, prize: t.prize?.places[0] ?? 0, closesIn: Math.max(0, Math.ceil((t.seatingUntil - now) / 1000)) }
          : null,
        prize: t && t.seatFee > 0 && t.prize
          ? {
              amount: t.prize.places[0] ?? 0,
              owner: winner === null ? null : (t.seats.find((s) => s.seat === winner)?.owner ?? null),
              signature: t.payout?.signature ?? null,
              refunded: Boolean(t.refund),
            }
          : null,
      },
    });
  }
}

/** How fast to play a hand so that it fits the time left in its slot (1 = the usual pace). */
function handPace(hand: HandResult, leftMs: number): number {
  const rounds = Math.max(...hand.agents.map((a) => a.steps.length));
  const usual = 1900 + rounds * 2350 + 900 + hand.dealerDraws.length * 700 + 1500;
  return Math.min(1, Math.max(0.2, leftMs / usual));
}

function settleBadge(a: AgentHand, chips: number): Partial<SeatView> {
  const amount = `${a.delta > 0 ? "+" : "−"}${Math.abs(a.delta)}`;
  switch (a.outcome) {
    case "blackjack":
      return { chips, badge: `BLACKJACK ${amount}`, tone: "good", mood: "pleased" };
    case "win":
      return { chips, badge: amount, tone: "good", mood: "pleased" };
    case "push":
      return { chips, badge: "PUSH", tone: "neutral", mood: "idle" };
    case "bust":
      return { chips, badge: `BUST ${amount}`, tone: "bad", mood: "bust" };
    case "surrender":
      return { chips, badge: `FOLD ${amount}`, tone: "bad", mood: "folded" };
    default:
      return { chips, badge: amount, tone: "bad", mood: "sour" };
  }
}

export const arena = new ArenaStore();
