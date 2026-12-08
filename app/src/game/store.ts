/**
 * The table, as the watch page sees it: seats, cards, the agents' reasoning,
 * live odds and the viewer's own bets. One store drives both the 3D scene and
 * the HUD. Today it runs a simulated game; the shape is what the live feed will fill.
 */
import { AgentHand, AGENTS, Card, handTotal, HANDS_PER_GAME, playHand, ranking, rng, STARTING_CHIPS } from "./blackjack";
import { buy, BuyQuote, Pool, priceOf, quoteBuy, quoteSell, seedPool, sell, setPrice, touch, winChances } from "./pools";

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

export interface ArenaState {
  tableNo: number;
  handNo: number;
  phase: Phase;
  seats: SeatView[];
  dealer: { cards: Card[]; holeHidden: boolean; total: number | null };
  caption: { seat: number; text: string } | null;
  odds: OddsView[];
  bettingOpen: boolean;
  /** Seconds until betting closes (the moment the final hand is dealt). */
  closesIn: number;
  wallet: number;
  winner: number | null;
  /** Result of the viewer's bets on the table that just finished. */
  payout: { staked: number; paid: number } | null;
}

/** `?speed=4` plays the table four times faster: handy for demos and for testing the end of a table. */
const SPEED = Math.min(20, Math.max(0.25, Number(new URLSearchParams(window.location.search).get("speed")) || 1));
const LOBBY_MS = 9000 / SPEED;
const SLOT_MS = 11500 / SPEED;
/** The result card stays readable even on a fast table. */
const FINAL_MS = 9500 / Math.min(SPEED, 2);
const SLOT_S = SLOT_MS / 1000;
const CLOSE_S = LOBBY_MS / 1000 + (HANDS_PER_GAME - 1) * SLOT_S;
/** Seconds of play between the first deal and the close of betting. */
export const PLAY_S = (HANDS_PER_GAME - 1) * SLOT_S;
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

  private state: ArenaState = {
    tableNo: 41, handNo: 0, phase: "lobby", seats: freshSeats(),
    dealer: { cards: [], holeHidden: true, total: null }, caption: null,
    odds: AGENTS.map((a) => ({ seat: a.seat, price: 0.25, prob: 0.25, drift: 0, shares: 0, cost: 0, value: 0 })),
    bettingOpen: true, closesIn: Math.round(CLOSE_S), wallet: START_WALLET, winner: null, payout: null,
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

  private remaining(): number {
    const { phase, handNo } = this.state;
    if (phase === "lobby") return Math.max(0, (this.lobbyEnd - now()) / 1000) + (HANDS_PER_GAME - 1) * SLOT_S;
    if (phase === "final" || handNo >= HANDS_PER_GAME) return 0;
    return (HANDS_PER_GAME - 1 - handNo) * SLOT_S + Math.max(0, (this.slotStart + SLOT_MS - now()) / 1000);
  }

  private sleep(ms: number, token: Token): Promise<void> {
    return new Promise((resolve, reject) =>
      setTimeout(() => (token.cancelled ? reject(new Cancelled()) : resolve()), ms),
    );
  }

  /** A pause inside a hand, in table time. */
  private beat(ms: number, token: Token): Promise<void> {
    return this.sleep(ms / SPEED, token);
  }

  // --- odds -------------------------------------------------------------------

  private syncPools() {
    if (!this.state.bettingOpen) return;
    const rem = this.remaining();
    for (const p of this.pools) touch(p, rem);
  }

  private oddsView(): OddsView[] {
    const { winner, bettingOpen } = this.state;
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
    this.set({ odds: this.oddsView(), wallet: this.wallet, closesIn: Math.ceil(this.remaining()) });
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

  quote(seat: number, stake: number): BuyQuote | null {
    if (!this.state.bettingOpen || !(stake > 0) || !this.pools[seat]) return null;
    const copy = { ...this.pools[seat] };
    touch(copy, this.remaining());
    return quoteBuy(copy, stake);
  }

  bet(seat: number, stake: number): { ok: boolean; message: string } {
    if (!this.state.bettingOpen) return { ok: false, message: "Betting is closed for this table" };
    if (!(stake > 0)) return { ok: false, message: "Enter a stake" };
    if (stake > this.wallet + 1e-9) return { ok: false, message: "Not enough balance" };
    this.syncPools();
    const q = buy(this.pools[seat], stake);
    this.wallet -= stake;
    this.positions[seat].shares += q.shares;
    this.positions[seat].cost += stake;
    this.publishOdds();
    return { ok: true, message: `${q.shares.toFixed(2)} shares of ${AGENTS[seat].name} at ${(q.avgPrice * 100).toFixed(1)}¢` };
  }

  cashOut(seat: number): { ok: boolean; message: string } {
    const pos = this.positions[seat];
    if (!this.state.bettingOpen) return { ok: false, message: "Betting is closed: positions settle at the end" };
    if (pos.shares <= 0) return { ok: false, message: "No position to cash out" };
    this.syncPools();
    const got = sell(this.pools[seat], pos.shares);
    this.wallet += got;
    this.positions[seat] = { shares: 0, cost: 0 };
    this.publishOdds();
    return { ok: true, message: `Cashed out ${AGENTS[seat].name} for ${got.toFixed(2)}` };
  }

  // --- game loop ------------------------------------------------------------------

  start() {
    this.stop();
    const token: Token = { cancelled: false };
    this.token = token;
    this.timer = setInterval(this.tick, 900);
    void (async () => {
      try {
        while (!token.cancelled) await this.playTable(token);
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
  }

  private async playTable(token: Token) {
    this.tableNo += 1;
    this.random = rng(this.tableNo * 7919 + 17);
    const chips = AGENTS.map(() => STARTING_CHIPS);
    this.pools = AGENTS.map(() => seedPool(POOL_BUDGET, 0.25, CLOSE_S));
    this.positions = AGENTS.map(() => ({ shares: 0, cost: 0 }));
    this.baseline = AGENTS.map(() => 0.25);
    if (this.wallet < 5) this.wallet = START_WALLET; // play money: refill a busted viewer
    this.lobbyEnd = now() + LOBBY_MS;
    this.state = { ...this.state, winner: null, bettingOpen: true };
    this.set({
      tableNo: this.tableNo, handNo: 0, phase: "lobby", seats: freshSeats(),
      dealer: { cards: [], holeHidden: true, total: null }, caption: null,
      payout: null, odds: this.oddsView(), wallet: this.wallet, closesIn: Math.ceil(this.remaining()),
    });
    await this.sleep(LOBBY_MS, token);

    for (let handNo = 1; handNo <= HANDS_PER_GAME; handNo++) {
      this.slotStart = now();
      const lastHand = handNo === HANDS_PER_GAME;
      if (lastHand) {
        // Betting closes before the final hand's cards are visible.
        this.syncPools();
        this.set({ bettingOpen: false });
      }
      const hand = playHand(handNo, chips, this.random, `t${this.tableNo}`);
      this.baseline = this.oddsView().map((o) => o.prob);

      // Deal: the same two cards to every agent.
      this.set({
        handNo, phase: "deal", caption: null,
        dealer: { cards: [hand.dealerUp, hand.dealerHole], holeHidden: true, total: hand.dealerUp.value },
        seats: this.state.seats.map((s) => ({
          ...s, bet: hand.agents[s.seat].bet, cards: [...hand.dealt], total: handTotal(hand.dealt).total,
          mood: "idle", badge: handTotal(hand.dealt).total === 21 ? "BLACKJACK" : null,
          tone: handTotal(hand.dealt).total === 21 ? "good" : "neutral",
        })),
      });
      await this.beat(1900, token);

      // Play: agents act in rounds; one agent's reasoning is shown per round.
      const rounds = Math.max(...hand.agents.map((a) => a.steps.length));
      for (let r = 0; r < rounds; r++) {
        const acting = hand.agents.filter((a) => a.steps[r]);
        const featured = acting.find((a) => a.seat === (handNo + r) % AGENTS.length) ?? acting[0];
        this.set({
          phase: "play",
          caption: { seat: featured.seat, text: featured.steps[r].why },
          seats: this.state.seats.map((s) => (hand.agents[s.seat].steps[r] ? { ...s, mood: "thinking", badge: null } : s)),
        });
        await this.beat(1500, token);
        this.seats((s) => {
          const step = hand.agents[s.seat].steps[r];
          if (!step) return null;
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
        await this.beat(850, token);
      }

      // Dealer: turn the hole card, then draw to 17.
      const shown = [hand.dealerUp, hand.dealerHole];
      this.set({ phase: "dealer", caption: null, dealer: { cards: [...shown], holeHidden: false, total: handTotal(shown).total } });
      await this.beat(900, token);
      for (const card of hand.dealerDraws) {
        shown.push(card);
        this.set({ dealer: { cards: [...shown], holeHidden: false, total: handTotal(shown).total } });
        await this.beat(700, token);
      }

      // Settle the hand, then the market reprices on the new chip counts.
      hand.agents.forEach((a) => (chips[a.seat] += a.delta));
      this.seats((s) => settleBadge(hand.agents[s.seat], chips[s.seat]));
      this.set({ phase: "settle" });
      this.reprice(chips, HANDS_PER_GAME - handNo);
      this.publishOdds();
      await this.sleep(Math.max(2000 / SPEED, this.slotStart + SLOT_MS - now()), token);
    }

    // Final: most chips wins; winning shares pay 1 each.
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
