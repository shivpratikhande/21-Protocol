/**
 * The maths an agent can ask for: what each move is worth on average (EV), and
 * how likely each agent is to win the whole table from here.
 *
 * Both work only from what an agent is allowed to see: its own cards, the
 * dealer's face-up card and the chip counts. Every unseen card is equally
 * likely to be anywhere in the unseen part of the deck. That is exactly true
 * here: each hand is a fresh 52-card deck, the agent never sees the hole card,
 * and it does not see the other agents' draws until the hand is over.
 *
 * Rules, as `playHand` in ./blackjack scores a hand:
 * - one 52-card deck per hand; the dealer stands on every 17, soft 17 included
 * - no peek: a dealer blackjack is just 21, so a player's three-card 21 pushes with it
 * - double: twice the stake, exactly one more card; surrender: lose half the stake
 * - a natural (two-card 21) is not played: it pays 3:2 unless the dealer also has one
 *
 * Pure: no timing, no browser or Node APIs. Used by the dealer's agent tools.
 */
import type { Card, Move } from "./blackjack";

/** Card counts by value: index 1 = ace, 2..9, 10 = ten, jack, queen and king. Index 0 unused. */
type Shoe = number[];

const FULL_SHOE: Shoe = [0, 4, 4, 4, 4, 4, 4, 4, 4, 4, 16];

/** Points of a card for counting: ace = 1 (promoted to 11 by `best`). */
const points = (c: Card) => (c.rank === "A" ? 1 : c.value);

/** Total of a hand held as a hard sum plus "has an ace". */
function best(hard: number, ace: boolean): { total: number; soft: boolean } {
  return ace && hard + 10 <= 21 ? { total: hard + 10, soft: true } : { total: hard, soft: false };
}

/** The deck minus the cards the agent can see. */
export function unseenShoe(seen: Card[]): Shoe {
  const shoe = [...FULL_SHOE];
  for (const c of seen) {
    const v = points(c);
    if (shoe[v] <= 0) throw new Error(`card ${c.rank}${c.suit} seen more often than the deck holds it`);
    shoe[v]--;
  }
  return shoe;
}

const key = (shoe: Shoe) => shoe.join(",");
const size = (shoe: Shoe) => shoe.reduce((a, b) => a + b, 0);

/** Dealer's final total as a distribution: index 17..21, and 22 for a bust. */
type DealerDist = Float64Array;

/** Cached dealer distributions per (up card, unseen shoe): every move of a hand reuses them. */
class DealerOdds {
  private memo = new Map<string, DealerDist>();

  constructor(private readonly up: number) {}

  /** The dealer's hole card and draws all come out of `shoe`. */
  final(shoe: Shoe): DealerDist {
    const k = key(shoe);
    let d = this.memo.get(k);
    if (!d) {
      d = new Float64Array(23);
      this.draw(this.up, this.up === 1, shoe, 1, d);
      this.memo.set(k, d);
    }
    return d;
  }

  private draw(hard: number, ace: boolean, shoe: Shoe, p: number, out: DealerDist) {
    const { total } = best(hard, ace);
    if (total >= 17) {
      out[Math.min(total, 22)] += p;
      return;
    }
    const n = size(shoe);
    for (let v = 1; v <= 10; v++) {
      const c = shoe[v];
      if (!c) continue;
      shoe[v]--;
      this.draw(hard + v, ace || v === 1, shoe, (p * c) / n, out);
      shoe[v]++;
    }
  }
}

/** EV of standing on `total` (per unit staked) against the dealer's distribution. */
function standEv(total: number, dealer: DealerDist): number {
  let ev = dealer[22]; // dealer busts
  for (let d = 17; d <= 21; d++) ev += d < total ? dealer[d] : d > total ? -dealer[d] : 0;
  return ev;
}

class HandOdds {
  private hitMemo = new Map<string, number>();

  constructor(private readonly dealer: DealerOdds) {}

  stand(hard: number, ace: boolean, shoe: Shoe): number {
    const { total } = best(hard, ace);
    return total > 21 ? -1 : standEv(total, this.dealer.final(shoe));
  }

  /** Best of hit / stand from here, playing on as well as possible. */
  play(hard: number, ace: boolean, shoe: Shoe): number {
    const { total } = best(hard, ace);
    if (total > 21) return -1;
    const stand = this.stand(hard, ace, shoe);
    if (total >= 21) return stand; // the table stops a hand at 21
    return Math.max(stand, this.hit(hard, ace, shoe));
  }

  /** Take one card, then keep playing as well as possible. */
  hit(hard: number, ace: boolean, shoe: Shoe): number {
    const k = `${hard}:${ace ? 1 : 0}:${key(shoe)}`;
    const hit = this.hitMemo.get(k);
    if (hit !== undefined) return hit;
    const n = size(shoe);
    let ev = 0;
    for (let v = 1; v <= 10; v++) {
      const c = shoe[v];
      if (!c) continue;
      shoe[v]--;
      ev += (c / n) * this.play(hard + v, ace || v === 1, shoe);
      shoe[v]++;
    }
    this.hitMemo.set(k, ev);
    return ev;
  }

  /** Twice the stake, exactly one card, then stand. */
  double(hard: number, ace: boolean, shoe: Shoe): number {
    const n = size(shoe);
    let ev = 0;
    for (let v = 1; v <= 10; v++) {
      const c = shoe[v];
      if (!c) continue;
      shoe[v]--;
      ev += (c / n) * this.stand(hard + v, ace || v === 1, shoe);
      shoe[v]++;
    }
    return 2 * ev;
  }
}

export interface MoveEv {
  move: Move;
  /** Average result per chip of the starting stake: +1 = win the stake, -1 = lose it. */
  ev: number;
}

export interface HandEv {
  /** The player's total and whether an ace is still counted as 11. */
  total: number;
  soft: boolean;
  /** Every move allowed right now, best first. */
  moves: MoveEv[];
  best: Move;
  /** Chance the dealer busts, from what the agent can see. */
  dealerBust: number;
}

/**
 * EV of each allowed move for `cards` against the dealer's `up` card.
 * Double and surrender are offered on the first two cards only.
 */
export function handEv(cards: Card[], up: Card): HandEv {
  if (cards.length < 2) throw new Error("a hand has at least two cards");
  const shoe = unseenShoe([...cards, up]);
  const hard = cards.reduce((a, c) => a + points(c), 0);
  const ace = cards.some((c) => c.rank === "A");
  const { total, soft } = best(hard, ace);
  const dealer = new DealerOdds(points(up));
  const odds = new HandOdds(dealer);

  const moves: MoveEv[] = [{ move: "stand", ev: odds.stand(hard, ace, shoe) }];
  if (total < 21) moves.push({ move: "hit", ev: odds.hit(hard, ace, shoe) });
  if (cards.length === 2 && total < 21) {
    moves.push({ move: "double", ev: odds.double(hard, ace, shoe) });
    moves.push({ move: "surrender", ev: -0.5 });
  }
  moves.sort((a, b) => b.ev - a.ev);
  return { total, soft, moves, best: moves[0].move, dealerBust: dealer.final(shoe)[22] };
}

/** Small seeded generator, so the same question gets the same answer. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Chips won or lost per hand when there is no history to go on. */
const DEFAULT_SWING = 60;

/**
 * Each agent's chance of finishing first, from the chip counts, the hands left
 * and how much each agent's chips have moved per hand so far (`history`: one
 * row of chip counts per hand dealt, oldest first). Agents see the same cards,
 * so their results move together; what separates them is how hard they bet.
 */
export function tableChances(chips: number[], handsLeft: number, history: number[][] = []): number[] {
  const swing = chips.map((_, seat) => {
    const deltas: number[] = [];
    for (let h = 1; h < history.length; h++) deltas.push(history[h][seat] - history[h - 1][seat]);
    if (deltas.length < 3) return DEFAULT_SWING;
    const mean = deltas.reduce((a, b) => a + b, 0) / deltas.length;
    const sd = Math.sqrt(deltas.reduce((a, d) => a + (d - mean) ** 2, 0) / (deltas.length - 1));
    return Math.max(10, sd);
  });
  const seed = chips.reduce((acc, c, i) => acc * 31 + c * (i + 7) + handsLeft, 17);
  return winChances(chips, handsLeft, swing, seeded(seed));
}

/**
 * What a sharp crowd would believe: each agent's chance of finishing first,
 * estimated by simulating the hands that are left. Agents see the same cards, so
 * their results are strongly correlated; what differs is how much they stake.
 */
export function winChances(chips: number[], handsLeft: number, swing: number[], random: () => number): number[] {
  const n = chips.length;
  if (handsLeft <= 0) {
    const best = Math.max(...chips);
    const first = chips.indexOf(best);
    return chips.map((_, i) => (i === first ? 1 : 0));
  }
  const gauss = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const wins = new Array<number>(n).fill(0);
  const samples = 500;
  const root = Math.sqrt(handsLeft);
  const shared = Math.sqrt(0.55);
  const own = Math.sqrt(0.45);
  for (let s = 0; s < samples; s++) {
    const common = gauss();
    let best = -Infinity;
    let who = 0;
    for (let i = 0; i < n; i++) {
      const final = chips[i] + swing[i] * root * (shared * common + own * gauss());
      if (final > best) {
        best = final;
        who = i;
      }
    }
    wins[who]++;
  }
  const floor = 0.015;
  const raw = wins.map((w) => Math.max(w / samples, floor));
  const sum = raw.reduce((a, b) => a + b, 0);
  return raw.map((r) => r / sum);
}
