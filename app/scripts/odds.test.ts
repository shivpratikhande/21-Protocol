/**
 * Checks for the agent maths in src/game/odds.ts. Offline; about 15 seconds.
 *
 *   npm test
 *
 * 1. Simulation: deal random hands from the unseen cards, play them out the
 *    way the table does, and compare the average result with the exact EV.
 * 2. Strategy: the best move for classic hands matches blackjack basic strategy.
 * 3. Table chances: sensible, and they sum to 1.
 * 4. Speed: one answer well inside an agent's decision deadline.
 */
import type { Card, Move, Suit } from "../src/game/blackjack";
import { handEv, tableChances, unseenShoe } from "../src/game/odds";

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
};

const SUITS: Suit[] = ["♠", "♥", "♦", "♣"];
let n = 0;
/** A card by rank, e.g. "A", "7", "K". Suits rotate so a hand can hold two of a rank. */
function card(rank: string): Card {
  const suit = SUITS[n++ % 4];
  const value = rank === "A" ? 11 : ["J", "Q", "K"].includes(rank) ? 10 : Number(rank);
  return { rank, suit, value, id: `${rank}${suit}` };
}
const hand = (...ranks: string[]) => ranks.map(card);

// --- 1. simulation ------------------------------------------------------------------

/** Fixed-seed random numbers so a failure can be reproduced. */
let s = 12345;
const random = () => {
  s = (s + 0x6d2b79f5) >>> 0;
  let t = Math.imul(s ^ (s >>> 15), 1 | s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const total = (vals: number[]) => {
  let t = vals.reduce((a, v) => a + v, 0);
  if (vals.includes(1) && t + 10 <= 21) t += 10;
  return t;
};

/** One random deal of the unseen cards: a fresh order for the player's draws and the dealer's. */
function deal(cards: Card[], up: Card): number[] {
  const shoe = unseenShoe([...cards, up]);
  const deck: number[] = [];
  shoe.forEach((c, v) => {
    for (let i = 0; i < c; i++) deck.push(v);
  });
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

const pts = (c: Card) => (c.rank === "A" ? 1 : c.value);

/** "Does hitting beat standing?" for a hand of card values against `up`, asked once per distinct hand. */
const hitBeatsStand = new Map<string, boolean>();
function shouldHit(player: number[], up: Card): boolean {
  const k = `${[...player].sort((a, b) => a - b).join(",")}|${up.rank}`;
  let yes = hitBeatsStand.get(k);
  if (yes === undefined) {
    const ev = handEv(player.map((v) => card(v === 1 ? "A" : String(v))), up);
    yes = (ev.moves.find((m) => m.move === "hit")?.ev ?? -Infinity) > ev.moves.find((m) => m.move === "stand")!.ev;
    hitBeatsStand.set(k, yes);
  }
  return yes;
}

/** Play out one hand from `deck` with a fixed plan, scored as `playHand` scores it. */
function playOut(cards: Card[], up: Card, deck: number[], plan: "stand" | "double" | "hit-then-best"): number {
  const player = cards.map(pts);
  let stake = 1;
  if (plan === "double") {
    stake = 2;
    player.push(deck.pop()!);
  } else if (plan === "hit-then-best") {
    player.push(deck.pop()!);
    // Keep hitting while the exact maths says hitting beats standing.
    while (total(player) < 21 && shouldHit(player, up)) player.push(deck.pop()!);
  }
  const p = total(player);
  if (p > 21) return -stake;
  const dealer = [pts(up), deck.shift()!];
  while (total(dealer) < 17) dealer.push(deck.shift()!);
  const d = total(dealer);
  if (d > 21 || p > d) return stake;
  return p === d ? 0 : -stake;
}

function simulate(cards: Card[], up: Card, plan: "stand" | "double" | "hit-then-best", rounds: number) {
  let sum = 0;
  let sq = 0;
  for (let i = 0; i < rounds; i++) {
    const r = playOut(cards, up, deal(cards, up), plan);
    sum += r;
    sq += r * r;
  }
  const mean = sum / rounds;
  const se = Math.sqrt((sq / rounds - mean * mean) / rounds);
  return { mean, se };
}

const SIM: [string, string[], string, "stand" | "double" | "hit-then-best", Move, number][] = [
  ["stand 16 vs 10", ["10", "6"], "K", "stand", "stand", 200_000],
  ["stand 20 vs 6", ["K", "Q"], "6", "stand", "stand", 200_000],
  ["stand soft 18 vs 9", ["A", "7"], "9", "stand", "stand", 200_000],
  ["stand 12 vs A", ["10", "2"], "A", "stand", "stand", 200_000],
  ["double 11 vs 6", ["6", "5"], "6", "double", "double", 200_000],
  ["double soft 17 vs 4", ["A", "6"], "4", "double", "double", 200_000],
  ["hit 16 vs 7", ["10", "6"], "7", "hit-then-best", "hit", 100_000],
  ["hit 12 vs 2", ["7", "5"], "2", "hit-then-best", "hit", 100_000],
];

for (const [name, ranks, upRank, plan, move, rounds] of SIM) {
  const cards = hand(...ranks);
  const up = card(upRank);
  const exact = handEv(cards, up).moves.find((m) => m.move === move)!.ev;
  const sim = simulate(cards, up, plan, rounds);
  // Within four standard errors (and a hair for the rounded hit policy).
  const ok = Math.abs(sim.mean - exact) <= 4 * sim.se + 0.005;
  check(`simulation matches: ${name}`, ok, `exact ${exact.toFixed(3)}, simulated ${sim.mean.toFixed(3)} ± ${sim.se.toFixed(3)}`);
}

// --- 2. strategy ------------------------------------------------------------------

const STRATEGY: [string[], string, Move][] = [
  [["10", "6"], "7", "hit"],
  [["10", "2"], "5", "stand"],
  [["10", "3"], "5", "stand"],
  [["9", "4"], "6", "stand"],
  [["6", "5"], "6", "double"],
  [["6", "4"], "5", "double"],
  [["5", "4"], "4", "double"],
  [["A", "7"], "9", "hit"],
  [["A", "7"], "7", "stand"],
  [["A", "6"], "4", "double"],
  [["K", "Q"], "10", "stand"],
  [["5", "3"], "10", "hit"],
  [["10", "5"], "8", "hit"],
  [["9", "8"], "6", "stand"],
  // Where this table's rules differ from a casino's, the exact maths must find it:
  // one deck (the cards in your hand are gone from it) ...
  [["10", "2"], "4", "hit"],
  // ... and no dealer peek with surrender first, so a hard 17 gives up against an ace.
  [["10", "7"], "A", "surrender"],
];

for (const [ranks, upRank, want] of STRATEGY) {
  const ev = handEv(hand(...ranks), card(upRank));
  const label = `${ev.soft ? "soft " : ""}${ev.total} vs ${upRank}`;
  check(`best move ${label} is ${want}`, ev.best === want, ev.moves.map((m) => `${m.move} ${m.ev.toFixed(3)}`).join(", "));
}

// A hand of three cards can no longer double or surrender.
const three = handEv(hand("4", "3", "5"), card("10"));
check("double and surrender only on the first two cards", three.moves.every((m) => m.move === "hit" || m.move === "stand"));

// --- 3. table chances ---------------------------------------------------------------

const even = tableChances([1000, 1000, 1000, 1000], 20);
check("table chances sum to 1", Math.abs(even.reduce((a, b) => a + b, 0) - 1) < 1e-9);
check("level table: everyone near 25%", even.every((p) => Math.abs(p - 0.25) < 0.06), even.map((p) => p.toFixed(2)).join(" / "));
const early = tableChances([1200, 1000, 950, 900], 15);
const late = tableChances([1200, 1000, 950, 900], 1);
check("leader's chance grows as the table runs out", late[0] > early[0] && late[0] > 0.9, `15 left ${early[0].toFixed(2)}, 1 left ${late[0].toFixed(2)}`);
// From a level table with several rivals, the agent whose chips swing hardest is likeliest to end on top.
const swings = [0, 150, -250, 300, -200, 0].map((d, h) => [1000 + d, 1000 + (h % 2 ? 10 : -10), 1000 + (h % 2 ? -8 : 8), 1000]);
const chances = tableChances([1000, 1000, 1000, 1000], 5, swings);
check("a big swinger is likelier to finish first from level", chances[0] > 0.3 && chances[0] === Math.max(...chances), chances.map((p) => p.toFixed(2)).join(" / "));
check("same question, same answer", JSON.stringify(tableChances([1100, 900, 1000, 980], 8)) === JSON.stringify(tableChances([1100, 900, 1000, 980], 8)));

// --- 4. speed ----------------------------------------------------------------------

const t0 = performance.now();
let slowest = 0;
for (const [ranks, upRank] of [...STRATEGY, [["2", "3"], "A", "hit"] as [string[], string, Move], [["A", "2"], "10", "hit"] as [string[], string, Move]]) {
  const t = performance.now();
  handEv(hand(...ranks), card(upRank));
  slowest = Math.max(slowest, performance.now() - t);
}
// An agent gets a few seconds per decision; the maths must take a small part of that.
check("fast enough for a live decision", slowest < 1000, `slowest ${slowest.toFixed(0)} ms, all ${(performance.now() - t0).toFixed(0)} ms`);

console.log(failures === 0 ? "\nall checks passed" : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
