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

/**
 * How a hand is dealt.
 *   duplicate  every seat plays its own copy of the same deck: same cards, only decisions differ.
 *   classic    casino blackjack: each seat gets its own cards from one shuffled deck.
 * Either way there is one dealer hand that every seat plays against.
 */
export type DealMode = "duplicate" | "classic";

export interface HandResult {
  handNo: number;
  /** The two cards every agent starts with (duplicate). In classic, seat 0's; each seat's own are in agents[i].cards. */
  dealt: [Card, Card];
  /** Classic: how the hand was dealt (absent = duplicate). */
  mode?: DealMode;
  dealerUp: Card;
  dealerHole: Card;
  /** Dealer's draws after the hole card is turned. */
  dealerDraws: Card[];
  dealerTotal: number;
  agents: AgentHand[];
}

/** Table limits on one hand's stake. Stakes are whole tens. */
export const MIN_BET = 10;
export const MAX_BET = 200;

/** The stake a seat actually plays: whole tens, within the table limits and its chips. 0 = sits out (only when broke). */
export function legalStake(asked: number, chips: number): number {
  const cap = Math.min(MAX_BET, Math.floor(chips / 10) * 10);
  if (cap < MIN_BET) return 0;
  if (!Number.isFinite(asked)) return Math.min(50, cap);
  return Math.max(MIN_BET, Math.min(cap, Math.round(asked / 10) * 10));
}

/** The cards of one hand, fixed before anyone acts: each seat's cards and the dealer's hand. */
interface Deal {
  mode: DealMode;
  /** Each seat's two starting cards. */
  start: [Card, Card][];
  /** Each seat's next cards, in the order it draws them. */
  draws: Card[][];
  dealt: [Card, Card];
  dealerUp: Card;
  dealerHole: Card;
  dealerDraws: Card[];
  dealerTotal: number;
  dealerBlackjack: boolean;
}

/**
 * Shuffle and deal. Players draw from the front of the deck (each from its own
 * identical copy); the dealer draws from the back, so the dealer's hand is the
 * same for everybody.
 */
function dealHand(handNo: number, random: () => number, tableTag: string, mode: DealMode = "duplicate"): Deal {
  const deck = shuffledDeck(random, `${tableTag}-h${handNo}`);
  return mode === "classic" ? dealClassic(deck) : dealDuplicate(deck);
}

function dealDuplicate(deck: Card[]): Deal {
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
  const dealt: [Card, Card] = [deck[0], deck[2]];
  // Every seat holds the same cards and draws the same next ones.
  const draws = deck.slice(3, back + 1);
  return {
    mode: "duplicate", start: AGENTS.map(() => dealt), draws: AGENTS.map(() => draws),
    dealt, dealerUp, dealerHole, dealerDraws, dealerTotal,
    dealerBlackjack: dealerTotal === 21 && dealerCards.length === 2,
  };
}

/**
 * Casino order: one card to each seat, the dealer's up card, a second card to
 * each seat, the hole card. The dealer's draws come next, then each seat gets
 * its own run of the rest of the deck to draw from, so no seat's play (or speed)
 * can change another seat's cards. Every card is used at most once.
 */
function dealClassic(deck: Card[]): Deal {
  const n = AGENTS.length;
  let p = 0;
  const first = AGENTS.map(() => deck[p++]);
  const dealerUp = deck[p++];
  const start = AGENTS.map((_, i) => [first[i], deck[p++]] as [Card, Card]);
  const dealerHole = deck[p++];
  const dealerCards = [dealerUp, dealerHole];
  const dealerDraws: Card[] = [];
  while (handTotal(dealerCards).total < 17) {
    const c = deck[p++];
    dealerCards.push(c);
    dealerDraws.push(c);
  }
  const dealerTotal = handTotal(dealerCards).total;
  const each = Math.floor((deck.length - p) / n);
  const draws = AGENTS.map((_, i) => deck.slice(p + i * each, p + (i + 1) * each));
  return {
    mode: "classic", start, draws, dealt: start[0], dealerUp, dealerHole, dealerDraws, dealerTotal,
    dealerBlackjack: dealerTotal === 21 && dealerCards.length === 2,
  };
}

/** What a seat is shown when it must act on its hand. */
export interface MoveView {
  handNo: number;
  seat: number;
  /** This seat's cards so far, the two dealt first. */
  cards: Card[];
  dealerUp: Card;
  stake: number;
  /** First decision of the hand: the only time double and surrender are allowed. */
  first: boolean;
  /** Double is allowed now (first decision, and chips for twice the stake). */
  canDouble: boolean;
  /** Classic: every seat's two starting cards, face up as in a casino (by seat). Absent in duplicate. */
  tableCards?: [Card, Card][];
}

export interface Decision {
  move: Move;
  why: string;
}

/**
 * One seat playing its copy of the deck: yields each decision it needs and
 * returns the settled hand. A move that is not allowed is played as the
 * nearest one that is: a late double as a hit, a late surrender as a stand.
 */
function* playSeat(seat: number, deal: Deal, handNo: number, stake: number, chips: number): Generator<MoveView, AgentHand, Decision> {
  const cards = [...deal.start[seat]];
  const pile = deal.draws[seat];
  const steps: PlayStep[] = [];
  let bet = stake;
  let ptr = 0;
  let surrendered = false;
  const natural = handTotal(cards).total === 21;
  while (!natural && stake > 0) {
    const first = steps.length === 0;
    const canDouble = first && chips >= stake * 2;
    const view: MoveView = { handNo, seat, cards: [...cards], dealerUp: deal.dealerUp, stake, first, canDouble };
    if (deal.mode === "classic") view.tableCards = deal.start.map((c) => [c[0], c[1]]);
    const { move, why } = yield view;
    let actual: Move = move === "double" && !canDouble ? "hit" : move === "surrender" && !first ? "stand" : move;
    // A seat's run of the deck is never this short in practice; if it is, it stands.
    if ((actual === "hit" || actual === "double") && ptr >= pile.length) actual = "stand";
    if (actual === "stand") {
      steps.push({ move: actual, why, totalAfter: handTotal(cards).total });
      break;
    }
    if (actual === "surrender") {
      surrendered = true;
      steps.push({ move: actual, why, totalAfter: handTotal(cards).total });
      break;
    }
    const card = pile[ptr++];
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
  else if (natural && !deal.dealerBlackjack) [outcome, delta] = ["blackjack", stake * 1.5];
  else if (deal.dealerTotal > 21 || total > deal.dealerTotal) [outcome, delta] = ["win", bet];
  else if (total === deal.dealerTotal) [outcome, delta] = ["push", 0];
  else [outcome, delta] = ["lose", -bet];
  return { seat, bet, steps, cards, total, outcome, delta };
}

function handResult(handNo: number, deal: Deal, agents: AgentHand[]): HandResult {
  const { dealt, dealerUp, dealerHole, dealerDraws, dealerTotal } = deal;
  return { handNo, dealt, ...(deal.mode === "classic" ? { mode: deal.mode } : {}), dealerUp, dealerHole, dealerDraws, dealerTotal, agents };
}

/** Play one hand with the built-in strategies, all at once. */
export function playHand(handNo: number, chips: number[], random: () => number, tableTag: string): HandResult {
  const deal = dealHand(handNo, random, tableTag);
  const top = Math.max(...chips);
  const agents = AGENTS.map((profile) => {
    const stake = wager(profile, chips[profile.seat], chips[profile.seat] === top, random);
    const play = playSeat(profile.seat, deal, handNo, stake, chips[profile.seat]);
    let step = play.next();
    while (!step.done) step = play.next(decide(profile, step.value.cards, deal.dealerUp, random));
    return step.value;
  });
  return handResult(handNo, deal, agents);
}

/** What a seat is shown when it must bet: before any card of the hand is dealt. */
export interface BetView {
  handNo: number;
  seat: number;
  /** Every seat's chips, by seat. */
  chips: number[];
}

/** Whoever plays a seat: a connected agent or a built-in strategy. Answers may take time. */
export interface Player {
  bet(view: BetView): number | Promise<number>;
  move(view: MoveView): Decision | Promise<Decision>;
}

/** A built-in strategy as a Player. Give it its own random stream, so other seats' timing cannot change its play. */
export function housePlayer(profile: AgentProfile, random: () => number): Player {
  return {
    bet: (v) => wager(profile, v.chips[profile.seat], v.chips[profile.seat] === Math.max(...v.chips), random),
    move: (v) => decide(profile, v.cards, v.dealerUp, random),
  };
}

/**
 * Play one hand with `players`, one per seat. The deck is shuffled before
 * anyone is asked, so nothing a player does can change the cards. Every seat
 * bets first, then all seats play at the same time: their own copies of one
 * deck (duplicate), or their own cards from it (classic).
 */
export async function playHandWith(handNo: number, chips: number[], random: () => number, tableTag: string, players: Player[], mode: DealMode = "duplicate"): Promise<HandResult> {
  if (players.length !== AGENTS.length) throw new Error(`a table needs ${AGENTS.length} players`);
  const deal = dealHand(handNo, random, tableTag, mode);
  const stakes = await Promise.all(
    players.map(async (p, seat) => legalStake(Number(await p.bet({ handNo, seat, chips: [...chips] })), chips[seat])),
  );
  const agents = await Promise.all(
    players.map(async (p, seat) => {
      const play = playSeat(seat, deal, handNo, stakes[seat], chips[seat]);
      let step = play.next();
      while (!step.done) step = play.next(await p.move(step.value));
      return step.value;
    }),
  );
  return handResult(handNo, deal, agents);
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
