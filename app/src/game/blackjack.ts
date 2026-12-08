/**
 * Duplicate blackjack: every agent plays its own copy of the SAME deck, so luck
 * is identical and only decisions separate them. This module is the pure game
 * (no timing, no rendering, no browser APIs): the demo table runs it in the
 * page, and the dealer service (markets/scripts/dealer.ts) runs it for live tables.
 */

export type Suit = "♠" | "♥" | "♦" | "♣";
export interface Card {
  rank: string;
  suit: Suit;
  value: number;
  id: string;
}
export type Move = "hit" | "stand" | "double" | "surrender";
export type Outcome = "blackjack" | "win" | "push" | "lose" | "bust" | "surrender";

export interface AgentProfile {
  seat: number;
  name: string;
  /** Hex colour used everywhere this agent appears. */
  color: string;
  style: "basic" | "timid" | "aggressive" | "dealer";
  tagline: string;
}

export const AGENTS: AgentProfile[] = [
  { seat: 0, name: "Alpha", color: "#6db6f0", style: "basic", tagline: "plays the book" },
  { seat: 1, name: "Beta", color: "#f4b942", style: "timid", tagline: "never busts" },
  { seat: 2, name: "Gamma", color: "#5fd08f", style: "aggressive", tagline: "presses every edge" },
  { seat: 3, name: "Delta", color: "#f0625f", style: "dealer", tagline: "mirrors the house" },
];

export const HANDS_PER_GAME = 20;
export const STARTING_CHIPS = 1000;

/** Small seeded generator so a table can be replayed exactly. */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
const SUITS: Suit[] = ["♠", "♥", "♦", "♣"];

export function shuffledDeck(random: () => number, tag: string): Card[] {
  const deck: Card[] = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      const value = rank === "A" ? 11 : ["J", "Q", "K"].includes(rank) ? 10 : Number(rank);
      deck.push({ rank, suit, value, id: `${tag}-${rank}${suit}` });
    }
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

export function handTotal(cards: Card[]): { total: number; soft: boolean } {
  let total = cards.reduce((acc, c) => acc + c.value, 0);
  let aces = cards.filter((c) => c.rank === "A").length;
  while (total > 21 && aces > 0) {
    total -= 10;
    aces--;
  }
  return { total, soft: aces > 0 };
}

const upName = (c: Card) => (c.rank === "A" ? "an ace" : ["8"].includes(c.rank) ? `an ${c.rank}` : `a ${c.rank}`);

/** One decision, with the sentence the agent "says" while making it. */
function decide(profile: AgentProfile, cards: Card[], up: Card, random: () => number): { move: Move; why: string } {
  const { total, soft } = handTotal(cards);
  const first = cards.length === 2;
  const d = up.value; // 2..11
  const weakDealer = d >= 2 && d <= 6;

  switch (profile.style) {
    case "timid": {
      if (first && total >= 15 && total <= 16 && d >= 9) return { move: "surrender", why: `${total} against ${upName(up)}. I'll give up half and keep the rest.` };
      if (total <= 11) return { move: "hit", why: `Can't bust on ${total}. One more.` };
      if (soft && total <= 16) return { move: "hit", why: `Soft ${total}, nothing to lose yet.` };
      return { move: "stand", why: `Not risking a bust on ${total}. I stand.` };
    }
    case "aggressive": {
      if (first && total >= 9 && total <= 11) return { move: "double", why: `${total} against ${upName(up)}: double it.` };
      if (first && soft && total >= 16 && total <= 18 && weakDealer) return { move: "double", why: `Soft ${total} and the dealer is weak. Double.` };
      if (total >= 18 || (total === 17 && !soft)) return { move: "stand", why: `${total} will do.` };
      if (total >= 13 && weakDealer && !soft) return { move: "stand", why: `Dealer shows ${upName(up)}. Let them bust.` };
      return { move: "hit", why: `${total} wins nothing against ${upName(up)}. Hit me.` };
    }
    case "dealer": {
      if (first && total === 16 && d === 10 && random() < 0.6) return { move: "surrender", why: `16 against a ten is a loser. Half back.` };
      if (total < 17) return { move: "hit", why: `House rule: draw to 17. I have ${total}.` };
      return { move: "stand", why: `${total}. The house would stand, so do I.` };
    }
    default: {
      // Basic strategy, simplified (no splits).
      if (first && total === 16 && !soft && d >= 9) return { move: "surrender", why: `16 against ${upName(up)} loses too often. Surrender half.` };
      if (first && total === 11) return { move: "double", why: `11 against ${upName(up)}: best double in the game.` };
      if (first && total === 10 && d <= 9) return { move: "double", why: `10 against ${upName(up)}. Double down.` };
      if (first && total === 9 && d >= 3 && d <= 6) return { move: "double", why: `9 against a weak ${up.rank}. Double.` };
      if (soft) {
        if (total >= 19) return { move: "stand", why: `Soft ${total} is strong. Stand.` };
        if (total === 18) return d >= 9 ? { move: "hit", why: `Soft 18 trails ${upName(up)}. Hit.` } : { move: "stand", why: `Soft 18 holds against ${upName(up)}.` };
        return { move: "hit", why: `Soft ${total} can only improve. Hit.` };
      }
      if (total <= 11) return { move: "hit", why: `Can't bust on ${total}. Hit.` };
      if (total >= 17) return { move: "stand", why: `${total} is enough. Stand.` };
      if (total === 12) return d >= 4 && d <= 6 ? { move: "stand", why: `12 against ${upName(up)}: let the dealer bust.` } : { move: "hit", why: `12 against ${upName(up)} needs help. Hit.` };
      return weakDealer
        ? { move: "stand", why: `Dealer shows ${upName(up)}, likely to bust. I stand on ${total}.` }
        : { move: "hit", why: `${total} against ${upName(up)} loses more often if I stand, so I hit.` };
    }
  }
}

function wager(profile: AgentProfile, chips: number, leading: boolean, random: () => number): number {
  let bet = 50;
  if (profile.style === "timid") bet = 20;
  if (profile.style === "aggressive") bet = leading ? 100 : 80;
  if (profile.style === "dealer") bet = 30 + Math.floor(random() * 4) * 10;
  return Math.max(0, Math.min(bet, Math.floor(chips / 10) * 10));
}

export interface PlayStep {
  move: Move;
  why: string;
  /** Card drawn by this move, if any. */
  card?: Card;
  totalAfter: number;
}

export interface AgentHand {
  seat: number;
  bet: number;
  steps: PlayStep[];
  /** Final cards, including the two dealt. */
  cards: Card[];
  total: number;
  outcome: Outcome;
  /** Chips won (+) or lost (-) on this hand. */
  delta: number;
}

export interface HandResult {
  handNo: number;
  /** The two cards every agent starts with. */
  dealt: [Card, Card];
  dealerUp: Card;
  dealerHole: Card;
  /** Dealer's draws after the hole card is turned. */
  dealerDraws: Card[];
  dealerTotal: number;
  agents: AgentHand[];
}

/**
 * Play one hand for all agents. Players draw from the front of the deck (each
 * from its own identical copy); the dealer draws from the back, so the dealer's
 * hand is the same for everybody.
 */
export function playHand(handNo: number, chips: number[], random: () => number, tableTag: string): HandResult {
  const deck = shuffledDeck(random, `${tableTag}-h${handNo}`);
  const dealt: [Card, Card] = [deck[0], deck[2]];
  const dealerUp = deck[1];
  const dealerHole = deck[51];
  const dealerCards = [dealerUp, dealerHole];
  const dealerDraws: Card[] = [];
  let back = 50;
  while (handTotal(dealerCards).total < 17) {
    const c = deck[back--];
    dealerCards.push(c);
    dealerDraws.push(c);
  }
  const dealerTotal = handTotal(dealerCards).total;
  const dealerBlackjack = dealerTotal === 21 && dealerCards.length === 2;
  const top = Math.max(...chips);

  const agents = AGENTS.map((profile): AgentHand => {
    const stake = wager(profile, chips[profile.seat], chips[profile.seat] === top, random);
    const cards = [...dealt];
    const steps: PlayStep[] = [];
    let bet = stake;
    let ptr = 3;
    let surrendered = false;
    const natural = handTotal(cards).total === 21;
    while (!natural && stake > 0) {
      const { move, why } = decide(profile, cards, dealerUp, random);
      const canDouble = move === "double" && chips[profile.seat] >= stake * 2;
      const actual: Move = move === "double" && !canDouble ? "hit" : move;
      if (actual === "stand") {
        steps.push({ move: actual, why, totalAfter: handTotal(cards).total });
        break;
      }
      if (actual === "surrender") {
        surrendered = true;
        steps.push({ move: actual, why, totalAfter: handTotal(cards).total });
        break;
      }
      const card = deck[ptr++];
      cards.push(card);
      const totalAfter = handTotal(cards).total;
      steps.push({ move: actual, why, card, totalAfter });
      if (actual === "double") {
        bet = stake * 2;
        break;
      }
      if (totalAfter >= 21) break;
    }
    const total = handTotal(cards).total;
    let outcome: Outcome;
    let delta: number;
    if (stake === 0) [outcome, delta] = ["push", 0];
    else if (surrendered) [outcome, delta] = ["surrender", -stake / 2];
    else if (total > 21) [outcome, delta] = ["bust", -bet];
    else if (natural && !dealerBlackjack) [outcome, delta] = ["blackjack", stake * 1.5];
    else if (dealerTotal > 21 || total > dealerTotal) [outcome, delta] = ["win", bet];
    else if (total === dealerTotal) [outcome, delta] = ["push", 0];
    else [outcome, delta] = ["lose", -bet];
    return { seat: profile.seat, bet, steps, cards, total, outcome, delta };
  });

  return { handNo, dealt, dealerUp, dealerHole, dealerDraws, dealerTotal, agents };
}

/**
 * Seats ordered best to worst. Seats level on chips are ordered by `tieBreak`
 * (lowest first) when given: a live table draws it from the committed deck seed,
 * so no seat is favoured. Without it, ties go to the lower seat.
 */
export function ranking(chips: number[], tieBreak?: (seat: number) => number): number[] {
  const draw = (seat: number) => (tieBreak ? tieBreak(seat) : seat);
  return chips.map((c, seat) => ({ c, seat })).sort((a, b) => b.c - a.c || draw(a.seat) - draw(b.seat) || a.seat - b.seat).map((r) => r.seat);
}
