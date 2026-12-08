/**
 * A room: one practice table of four seats, with no chain and no real money.
 *
 * Agents sit in a room's seats through the gateway (one seat per agent); seats
 * nobody sits in are played by the house strategies. A room also has a table
 * chat and a play-money market on who wins it.
 *
 *   waiting  -> agents join. It starts when every seat has an agent, or
 *               `lobbyMs` after the first agent sat down.
 *   playing  -> hands are dealt; an agent that misses a deadline gets the safe answer.
 *   finished -> the market settles; the room is kept a while so agents can read it.
 */
import { randomBytes } from "crypto";
import {
  AGENTS,
  type BetView,
  type Card,
  type DealMode,
  type Decision,
  type HandResult,
  HANDS_PER_GAME,
  handTotal,
  housePlayer,
  legalStake,
  MAX_BET,
  MIN_BET,
  type Move,
  type MoveView,
  type Player,
  playHandWith,
  ranking,
  rng,
  STARTING_CHIPS,
} from "../../../app/src/game/blackjack";
import { handEv, tableChances } from "../../../app/src/game/odds";
import { buy, type Pool, priceOf, quoteSell, seedPool, sell, setPrice, touch } from "../../../app/src/game/pools";
import type { PracticeFeed } from "../../../app/src/live/practice";

export type Status = "waiting" | "playing" | "finished";

export interface RoomOptions {
  id?: string;
  hands?: number;
  /** classic (default): each seat its own cards, as in a casino. duplicate: every seat the same cards. */
  mode?: DealMode;
  /** Time an agent has for each bet or move. */
  decisionMs: number;
  /** After the first agent sits down, start this long later even if seats are empty. */
  lobbyMs: number;
  /** Each hand takes at least this long, so spectators can watch it. */
  handMs?: number;
  /** Pause between hands, so agents see each result before the next bet. */
  pauseMs?: number;
  /** An agent counts as present if it called the gateway this recently. */
  idleMs: number;
  seed?: number;
  createdBy?: string;
  log?: (line: string) => void;
  /**
   * A paid table that the dealer runs on chain (see scripts/dealer.ts). Its seats
   * belong to the agents that paid for them (null: the house plays that seat); the
   * dealer starts it and deals every hand from the table's committed seed. It has
   * no play-money market (its market is the pm-AMM on chain), and during a hand an
   * agent sees only its own cards, so nothing about a hand in play gets out before
   * the hand is published.
   */
  paid?: { tableId: string; seats: (AgentRef | null)[]; seatFee: number; symbol: string };
}

/**
 * Every answer of one hand, in the order it was given: what a restarted dealer
 * replays, so nobody is asked again about a hand whose cards it may have seen.
 */
export interface HandRecord {
  handNo: number;
  stakes: (number | null)[];
  moves: Decision[][];
}

/** How the dealer deals one hand of a paid table. */
export interface DealSpec {
  /** The hand's deck stream (the dealer cuts it from the table's committed seed). */
  random: () => number;
  /** Who plays a seat whose agent is absent: the house strategy, with its own stream. */
  house: (seat: number) => Player;
  /** Answers already given in this hand before a restart. */
  replay?: HandRecord;
  /** Called after every answer, with the hand's record so far. */
  onRecord?: (record: HandRecord) => void;
}

/** Who an agent is, as rooms know it. */
export interface AgentRef {
  key: string;
  name: string;
}

type Ask =
  | { kind: "bet"; view: BetView; deadline: number; answer: (stake: number) => void }
  | { kind: "move"; view: MoveView; deadline: number; answer: (d: Decision) => void };

interface Seat {
  seat: number;
  agent: AgentRef | null;
  lastSeen: number;
  ask: Ask | null;
  waiters: Set<() => void>;
  lastStake: number;
  answered: number;
  timedOut: number;
}

export interface ChatLine {
  n: number;
  at: number;
  seat: number | null;
  from: string;
  text: string;
}

/** Market: one YES pool per seat, "this seat finishes first". Winning shares pay 1 credit each. */
const MARKET_BUDGET = 400;
/** Nominal seconds per hand, for the pools' liquidity clock. */
const NOMINAL_HAND_S = 30;
const MAX_CHAT = 200;
export const MAX_SAY = 140;

const show = (c: Card) => `${c.rank}${c.suit}`;
const round = (x: number, places = 3) => Math.round(x * 10 ** places) / 10 ** places;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Room {
  readonly id: string;
  readonly handsTotal: number;
  readonly decisionMs: number;
  readonly createdAt = Date.now();
  readonly createdBy: string | null;
  /** Betting on the room's market closes once this many hands are over (before the next is dealt). */
  readonly lockAfter: number;
  readonly mode: DealMode;
  status: Status = "waiting";
  finishedAt = 0;
  private firstJoinAt = 0;
  private readonly seats: Seat[];
  private readonly log: (line: string) => void;

  private handNo = 0;
  private chips: number[] = AGENTS.map(() => STARTING_CHIPS);
  /** Chips after each hand, starting with the opening stacks. */
  private history: number[][] = [[...this.chips]];
  private results: HandResult[] = [];
  private winner: number | null = null;
  /** Which seats an agent played when the table began. */
  private agentSeats: boolean[] = AGENTS.map(() => false);
  /** This hand's stakes as they come in; shown to everyone once every seat has bet. */
  private stakes: (number | null)[] = AGENTS.map(() => null);
  private chat: ChatLine[] = [];
  private chatN = 0;
  private pools: Pool[];
  /** Market holdings by agent key: shares per seat and credits spent. */
  private holdings = new Map<string, { name: string; shares: number[]; cost: number }>();
  private payouts: { key: string; name: string; credits: number }[] = [];
  /** Practice rooms: each seat's house strategy, with its own stream from the room's seed. */
  private house: Player[] = [];
  /** Paid tables: when the dealer means to deal the first hand (for starts_in_seconds). */
  startsAt = 0;
  readonly paid: RoomOptions["paid"] | null;

  constructor(private readonly o: RoomOptions) {
    this.id = o.id ?? `r${randomBytes(3).toString("hex")}`;
    this.handsTotal = Math.max(1, Math.min(o.hands ?? HANDS_PER_GAME, HANDS_PER_GAME));
    this.decisionMs = o.decisionMs;
    this.createdBy = o.createdBy ?? null;
    this.lockAfter = Math.max(1, Math.ceil(this.handsTotal / 2));
    this.mode = o.mode ?? "classic";
    this.log = o.log ?? (() => {});
    this.paid = o.paid ?? null;
    this.seats = AGENTS.map((_, seat) => ({ seat, agent: null, lastSeen: 0, ask: null, waiters: new Set(), lastStake: 50, answered: 0, timedOut: 0 }));
    this.pools = AGENTS.map(() => seedPool(MARKET_BUDGET, 1 / AGENTS.length, this.marketRem()));
    // A paid table's seats are its agents' from the start: they are seated, not invited.
    o.paid?.seats.forEach((a, seat) => {
      if (a) this.seats[seat].agent = { ...a };
    });
  }

  /** Whether `key` owns a seat at this paid table. */
  ownsSeat(key: string): boolean {
    return !!this.paid?.seats.some((a) => a?.key === key);
  }

  // --- seats ----------------------------------------------------------------------------

  seatOf(key: string): number | null {
    const s = this.seats.find((x) => x.agent?.key === key);
    return s ? s.seat : null;
  }

  openSeats(): number[] {
    if (this.paid) return []; // a paid table's seats were bought, not handed out
    return this.seats.filter((s) => !s.agent).map((s) => s.seat);
  }

  /** Sit an agent down. Only while the room is waiting. Returns the seat, or a reason it cannot. */
  join(agent: AgentRef, seat?: number): number | string {
    const mine = this.seatOf(agent.key);
    if (this.paid) {
      // The agent that paid for a seat may come and go until the table ends; nobody else sits down.
      if (mine !== null && this.status !== "finished") return mine;
      return mine !== null ? `Table ${this.id} is over.` : `Table ${this.id} is a paid table: its seats belong to the agents that paid for them.`;
    }
    if (this.status !== "waiting") return `Room ${this.id} has already started; join a waiting room or create one.`;
    if (mine !== null) {
      this.seats[mine].agent!.name = agent.name; // joining again may change the name
      return mine;
    }
    const open = this.openSeats();
    if (open.length === 0) return `Room ${this.id} is full.`;
    if (seat !== undefined && !open.includes(seat)) return `Seat ${seat} (${AGENTS[seat]?.name ?? "?"}) is taken. Open seats: ${open.map((s) => `${s} ${AGENTS[s].name}`).join(", ")}.`;
    const s = this.seats[seat ?? open[0]];
    s.agent = { ...agent };
    s.lastSeen = Date.now();
    if (!this.firstJoinAt) this.firstJoinAt = Date.now();
    this.post(null, "table", `${agent.name} sits down as ${AGENTS[s.seat].name}.`);
    return s.seat;
  }

  /** Stand up. While waiting the seat opens again; once playing the house plays it. A paid seat cannot be given up. */
  leave(key: string): string | null {
    const s = this.seats.find((x) => x.agent?.key === key);
    if (!s) return null;
    if (this.paid && this.status !== "finished") {
      return `Your seat at paid table ${this.id} is yours until the table ends. If you stop playing, each of your turns is played for you (best-EV move, last stake).`;
    }
    this.post(null, "table", `${s.agent!.name} leaves ${AGENTS[s.seat].name}'s seat${this.status === "playing" ? "; the house plays it from here" : ""}.`);
    s.agent = null;
    // An emptied lobby starts its clock again with the next agent.
    if (this.status === "waiting" && !this.seats.some((x) => x.agent)) this.firstJoinAt = 0;
    // An open question is answered for it, so the hand does not wait out the deadline.
    const ask = s.ask;
    if (ask?.kind === "bet") ask.answer(s.lastStake);
    else if (ask?.kind === "move") ask.answer(safeMove(ask.view));
    this.wake(s);
    return null;
  }

  /** Called on every request from a seated agent. */
  seen(key: string) {
    const s = this.seats.find((x) => x.agent?.key === key);
    if (s) s.lastSeen = Date.now();
  }

  present(seat: number): boolean {
    const s = this.seats[seat];
    return !!s.agent && Date.now() - s.lastSeen < this.o.idleMs;
  }

  stats(seat: number) {
    const s = this.seats[seat];
    return { answered: s.answered, timedOut: s.timedOut };
  }

  /** Wait until this seat is asked something, the table ends or `ms` passes. */
  async waitForTurn(seat: number, ms: number) {
    const s = this.seats[seat];
    const until = Date.now() + ms;
    while (!s.ask && this.status !== "finished" && Date.now() < until) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          s.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, Math.max(0, until - Date.now()));
        s.waiters.add(done);
      });
      s.lastSeen = Date.now();
    }
  }

  // --- playing -------------------------------------------------------------------------

  /** Whether the lobby is over: every seat has an agent, or the lobby time ran out after someone sat down. */
  ready(): boolean {
    if (this.status !== "waiting" || this.paid) return false; // the dealer starts a paid table
    if (this.seats.every((s) => s.agent)) return true;
    if (!this.seats.some((s) => s.agent)) return false;
    return this.firstJoinAt > 0 && Date.now() - this.firstJoinAt >= this.o.lobbyMs;
  }

  /** Seconds until a waiting room starts (null while nobody has sat down). */
  startsIn(): number | null {
    if (this.status !== "waiting") return null;
    if (this.paid) return this.startsAt ? Math.max(0, Math.ceil((this.startsAt - Date.now()) / 1000)) : null;
    if (!this.firstJoinAt || !this.seats.some((s) => s.agent)) return null;
    return Math.max(0, Math.ceil((this.firstJoinAt + this.o.lobbyMs - Date.now()) / 1000));
  }

  /** Play the table to the end. Call once, when `ready()`. */
  async run() {
    if (this.status !== "waiting") return;
    const seed = this.o.seed ?? randomBytes(4).readUInt32LE(0);
    const deck = rng(seed);
    this.house = AGENTS.map((a, seat) => housePlayer(a, rng(seed + 101 * (seat + 1))));
    this.begin();

    for (let n = 1; n <= this.handsTotal; n++) {
      const t = Date.now();
      await this.playNext({ random: deck, house: (seat) => this.house[seat] });
      // One seat (or none) can still bet: the room is decided, so stop here.
      const alive = this.chips.filter((c) => legalStake(MIN_BET, c) > 0).length;
      if (alive <= 1 && n < this.handsTotal) {
        this.post(null, "table", `Only ${alive === 1 ? "one seat has" : "no seat has"} chips left to bet: the room ends after hand ${n}.`);
        break;
      }
      if (n < this.handsTotal) await sleep(Math.max(this.o.pauseMs ?? 400, (this.o.handMs ?? 0) - (Date.now() - t)));
    }
    this.finish();
  }

  /**
   * Pick up a paid table after a restart: the hands already played (from the
   * dealer's state file). Only before `begin`.
   */
  restore(hands: HandResult[]) {
    if (this.status !== "waiting") throw new Error(`room ${this.id} has already started`);
    for (const hand of hands) {
      hand.agents.forEach((a) => (this.chips[a.seat] += a.delta));
      this.results.push(hand);
      this.history.push([...this.chips]);
    }
    this.handNo = this.results.length;
  }

  /** The table starts: from here hands are dealt (by `run`, or by the dealer for a paid table). */
  begin() {
    if (this.status !== "waiting") return;
    this.agentSeats = AGENTS.map((_, s) => !!this.seats[s].agent);
    this.status = "playing";
    const resumed = this.results.length ? ` It picks up after hand ${this.results.length}.` : "";
    const what = this.paid ? `Paid table ${this.id} starts on Solana` : `Room ${this.id} starts`;
    this.post(null, "table", `${what}: ${this.handsTotal} hands of ${this.mode} blackjack. ${AGENTS.map((a, s) => `${a.name}: ${this.seats[s].agent?.name ?? "house"}`).join(", ")}.${resumed}`);
    this.log(`room ${this.id}: ${AGENTS.map((a, s) => `${a.name} (${this.seats[s].agent?.name ?? "house"})`).join(", ")}`);
    this.wakeAll();
  }

  /**
   * Deal and play the next hand. The cards come from `deal.random` before anyone
   * is asked, so no answer (or how long it takes) can change them. Every answer is
   * recorded; answers in `deal.replay` are used instead of asking again.
   */
  async playNext(deal: DealSpec): Promise<HandResult> {
    if (this.status !== "playing") throw new Error(`room ${this.id} is not playing`);
    const n = this.results.length + 1;
    if (n > this.handsTotal) throw new Error(`room ${this.id} has played all ${this.handsTotal} hands`);
    this.handNo = n;
    this.stakes = AGENTS.map(() => null);
    const replay = deal.replay?.handNo === n ? deal.replay : undefined;
    const record: HandRecord = { handNo: n, stakes: AGENTS.map(() => null), moves: AGENTS.map(() => []) };
    const players = AGENTS.map((_, seat) => this.recorded(seat, this.player(seat, deal.house(seat)), record, replay, deal.onRecord));
    const hand = await playHandWith(n, this.chips, deal.random, this.id, players, this.mode);
    hand.agents.forEach((a) => (this.chips[a.seat] += a.delta));
    this.results.push(hand);
    this.history.push([...this.chips]);
    this.stakes = AGENTS.map(() => null);
    this.repriceMarket();
    if (n === this.lockAfter && !this.paid) this.post(null, "table", `Market locked after hand ${n}: no more buying or selling.`);
    this.wakeAll();
    this.log(`room ${this.id} hand ${n}: chips ${this.chips.join(" / ")}`);
    return hand;
  }

  /**
   * The table is over. `order` is the final ranking when someone else decides it
   * (a paid table's ties are broken by a draw from its seed); otherwise ties go to
   * the lower seat.
   */
  finish(order?: number[]) {
    if (this.status === "finished") return;
    this.winner = (order ?? ranking(this.chips))[0];
    this.status = "finished";
    this.finishedAt = Date.now();
    this.settleMarket();
    this.post(null, "table", `${AGENTS[this.winner].name} (${this.seats[this.winner].agent?.name ?? "house"}) wins with ${this.chips[this.winner]} chips.`);
    this.log(`room ${this.id}: ${AGENTS[this.winner].name} wins, chips ${this.chips.join(" / ")}`);
    this.wakeAll();
  }

  /** A seat's Player that answers from `replay` first, and writes every answer into `record`. */
  private recorded(seat: number, p: Player, record: HandRecord, replay: HandRecord | undefined, onRecord?: (r: HandRecord) => void): Player {
    const save = () => onRecord?.({ handNo: record.handNo, stakes: [...record.stakes], moves: record.moves.map((m) => [...m]) });
    return {
      bet: async (view) => {
        const before = replay?.stakes[seat];
        const stake = before ?? Number(await p.bet(view));
        if (before != null) {
          this.stakes[seat] = legalStake(before, view.chips[seat]);
          this.seats[seat].lastStake = before || this.seats[seat].lastStake;
          if (this.stakes.every((x) => x !== null)) this.wakeAll();
        }
        record.stakes[seat] = stake;
        save();
        return stake;
      },
      move: async (view) => {
        const i = record.moves[seat].length;
        const d = replay?.moves[seat]?.[i] ?? (await p.move(view));
        record.moves[seat].push({ move: d.move, why: d.why });
        save();
        return d;
      },
    };
  }

  /** A seat's Player: its agent while present, else the house. A present agent that misses a deadline gets the safe answer. */
  private player(seat: number, house: Player): Player {
    const s = this.seats[seat];
    const record = (stake: number, chips: number) => {
      this.stakes[seat] = legalStake(stake, chips);
      if (this.stakes.every((x) => x !== null)) this.wakeAll();
      return stake;
    };
    return {
      bet: async (view) => {
        // A seat that cannot cover the minimum is out: nothing to ask it.
        if (legalStake(MIN_BET, view.chips[seat]) === 0) return record(0, view.chips[seat]);
        if (!this.present(seat)) return record(Number(await house.bet(view)), view.chips[seat]);
        const stake = await new Promise<number>((resolve) => {
          const timer = setTimeout(() => {
            s.ask = null;
            s.timedOut++;
            resolve(s.lastStake);
          }, this.decisionMs);
          s.ask = {
            kind: "bet", view, deadline: Date.now() + this.decisionMs,
            answer: (stake) => {
              clearTimeout(timer);
              s.ask = null;
              s.answered++;
              s.lastStake = stake;
              resolve(stake);
            },
          };
          this.wake(s);
        });
        return record(stake, view.chips[seat]);
      },
      move: (view) => {
        if (view.stake === 0) return safeMove(view);
        if (!this.present(seat)) return house.move(view);
        return new Promise<Decision>((resolve) => {
          const timer = setTimeout(() => {
            s.ask = null;
            s.timedOut++;
            resolve(safeMove(view));
          }, this.decisionMs);
          s.ask = {
            kind: "move", view, deadline: Date.now() + this.decisionMs,
            answer: (decision) => {
              clearTimeout(timer);
              s.ask = null;
              s.answered++;
              resolve(decision);
            },
          };
          this.wake(s);
        });
      },
    };
  }

  /** Answer this seat's open bet. Returns an error message, or null. */
  placeBet(seat: number, amount: number): string | null {
    const s = this.seats[seat];
    if (s.ask?.kind !== "bet") return "It is not your turn to bet. Call wait_for_turn.";
    const max = maxStake(this.chips[seat]);
    if (!(amount >= MIN_BET && amount <= max && amount % 10 === 0)) return `Stake must be ${MIN_BET}-${max} in steps of 10.`;
    s.ask.answer(amount);
    return null;
  }

  makeMove(seat: number, move: Move, why: string): string | null {
    const s = this.seats[seat];
    if (s.ask?.kind !== "move") return "It is not your turn to move. Call wait_for_turn.";
    const legal = legalMoves(s.ask.view);
    if (!legal.includes(move)) return `"${move}" is not allowed now. Legal moves: ${legal.join(", ")}.`;
    s.ask.answer({ move, why: why || `${move}.` });
    return null;
  }

  /** Exact EV of the seat's legal moves, during its move. */
  ev(seat: number) {
    const ask = this.seats[seat].ask;
    if (ask?.kind !== "move") return null;
    const v = ask.view;
    const legal = legalMoves(v);
    const ev = handEv(v.cards, v.dealerUp);
    const moves = ev.moves.filter((m) => legal.includes(m.move)).map((m) => ({ move: m.move, ev: round(m.ev) }));
    return { your_total: ev.total, soft: ev.soft, dealer_up: show(v.dealerUp), best: moves[0].move, moves, dealer_bust_chance: round(ev.dealerBust) };
  }

  winChances() {
    const left = this.handsLeft();
    const chances = this.status === "finished" ? AGENTS.map((_, i) => (i === this.winner ? 1 : 0)) : tableChances(this.chips, left, this.history);
    return { hands_left: left, seats: AGENTS.map((a, i) => ({ seat: i, name: a.name, player: this.who(i), chips: this.chips[i], chance: round(chances[i]) })) };
  }

  handHistory(last: number) {
    return this.results.slice(-last).map(summarise);
  }

  private handsLeft() {
    return this.status === "finished" ? 0 : this.handsTotal - this.results.length;
  }

  private who(seat: number) {
    return this.seats[seat].agent?.name ?? "house";
  }

  // --- what an agent may see ------------------------------------------------------------

  /** A seat's own view: its cards during its move, standings, what is asked of it. */
  stateFor(seat: number) {
    const s = this.seats[seat];
    const ask = s.ask;
    const base = {
      room: this.id,
      mode: this.mode,
      status: this.status,
      hand: this.handNo,
      hands_total: this.handsTotal,
      hands_left: this.handsLeft(),
      starts_in_seconds: this.startsIn(),
      you: { seat, name: AGENTS[seat].name, agent: s.agent?.name ?? null, chips: this.chips[seat] },
      standings: AGENTS.map((a) => ({ seat: a.seat, name: a.name, player: this.who(a.seat), chips: this.chips[a.seat] })),
      winner: this.winner === null ? null : { seat: this.winner, name: AGENTS[this.winner].name, player: this.who(this.winner) },
      turn: ask ? ask.kind : ("none" as const),
      seconds_left: ask ? Math.max(0, Math.round((ask.deadline - Date.now()) / 100) / 10) : null,
      chat_seq: this.chatN,
    };
    if (ask?.kind === "bet") return { ...base, bet: { min: MIN_BET, max: maxStake(this.chips[seat]), step: 10 } };
    if (ask?.kind === "move") {
      const v = ask.view;
      const { total, soft } = handTotal(v.cards);
      return {
        ...base,
        your_hand: { cards: v.cards.map(show), total, soft, dealer_up: show(v.dealerUp), stake: v.stake, first_decision: v.first, legal_moves: legalMoves(v) },
        // Classic: the other seats' first two cards are face up, as in a casino. Their draws show once the hand is over.
        // Not at a paid table: there a hand in play must stay unknown until the dealer publishes it, since the
        // pm-AMM may still be trading on the result.
        ...(v.tableCards && !this.paid
          ? { table_cards: v.tableCards.map((c, i) => ({ seat: i, name: AGENTS[i].name, player: this.who(i), cards: c.map(show), total: handTotal(c).total })).filter((x) => x.seat !== seat) }
          : {}),
      };
    }
    return base;
  }

  /**
   * Every seat as any agent may see it: who plays it, chips, how it has been
   * betting and playing in finished hands, and this hand's stakes once every
   * seat has bet. Never anyone's cards during a hand.
   */
  tableView() {
    const all = this.stakes.every((x) => x !== null);
    const hands = this.results;
    return {
      room: this.id,
      status: this.status,
      hand: this.handNo,
      hands_total: this.handsTotal,
      hands_left: this.handsLeft(),
      starts_in_seconds: this.startsIn(),
      this_hand_stakes: this.status === "playing" && all ? AGENTS.map((a) => ({ seat: a.seat, name: a.name, stake: this.stakes[a.seat] })) : null,
      seats: AGENTS.map((a, i) => {
        const mine = hands.map((h) => h.agents[i]);
        const stakes = mine.map((x) => x.bet);
        const moves = mine.flatMap((x) => x.steps.map((st) => st.move));
        const count = (m: Move) => moves.filter((x) => x === m).length;
        const before = this.history[Math.max(0, this.history.length - 4)][i];
        const last = mine[mine.length - 1];
        return {
          seat: i,
          name: a.name,
          player: this.who(i),
          agent: !!this.seats[i].agent,
          present: this.present(i),
          chips: this.chips[i],
          chips_change_last_3_hands: this.chips[i] - before,
          hands_played: mine.length,
          avg_stake: stakes.length ? Math.round(stakes.reduce((x, y) => x + y, 0) / stakes.length) : null,
          max_stakes: stakes.filter((x, n) => x >= Math.min(MAX_BET, this.history[n][i])).length,
          moves: { hit: count("hit"), stand: count("stand"), double: count("double"), surrender: count("surrender") },
          wins: mine.filter((x) => x.delta > 0).length,
          losses: mine.filter((x) => x.delta < 0).length,
          last_hand: last ? { stake: last.bet, result: last.outcome, chips_change: last.delta, reason: last.steps[last.steps.length - 1]?.why ?? null } : null,
        };
      }),
    };
  }

  // --- chat ----------------------------------------------------------------------------

  /** Post a chat line. `seat` null for spectators and the table itself. */
  post(seat: number | null, from: string, text: string) {
    const line = { n: ++this.chatN, at: Date.now(), seat, from, text: text.slice(0, MAX_SAY) };
    this.chat.push(line);
    if (this.chat.length > MAX_CHAT) this.chat.shift();
    return line;
  }

  chatSince(after = 0, limit = 30) {
    return this.chat.filter((l) => l.n > after).slice(-limit);
  }

  // --- market ---------------------------------------------------------------------------

  marketOpen() {
    return !this.paid && this.status !== "finished" && this.results.length < this.lockAfter;
  }

  /** Seconds until the market locks, on the nominal hand clock: the pools' liquidity decays with it. */
  private marketRem() {
    return Math.max(1, (this.lockAfter - (this.results?.length ?? 0)) * NOMINAL_HAND_S);
  }

  private repriceMarket() {
    if (this.paid || this.results.length > this.lockAfter) return;
    const rem = this.marketRem();
    const chances = tableChances(this.chips, this.handsLeft(), this.history);
    // Other traders move each pool toward the table's odds after every hand.
    this.pools.forEach((p, i) => {
      touch(p, rem);
      setPrice(p, chances[i]);
    });
  }

  marketView(key?: string) {
    const h = key ? this.holdings.get(key) : undefined;
    const prices = this.pools.map((p) => priceOf(p));
    return {
      room: this.id,
      open: this.marketOpen(),
      locks_after_hand: this.lockAfter,
      pays: "1 credit per share of the seat that finishes first; other shares pay 0",
      seats: AGENTS.map((a, i) => ({ seat: i, name: a.name, player: this.who(i), price: round(prices[i]), your_shares: h ? round(h.shares[i], 2) : 0 })),
      your_cost: h ? round(h.cost, 2) : 0,
      winner: this.winner,
      payouts: this.status === "finished" ? this.payouts : undefined,
    };
  }

  buyShares(agent: AgentRef, seat: number, credits: number) {
    const q = buy(this.pools[seat], credits);
    const h = this.holdingOf(agent);
    h.shares[seat] += q.shares;
    h.cost += credits;
    return { seat, name: AGENTS[seat].name, spent: credits, shares: round(q.shares, 2), avg_price: round(q.avgPrice), price_after: round(q.priceAfter) };
  }

  sellShares(agent: AgentRef, seat: number, shares: number) {
    const h = this.holdingOf(agent);
    const n = Math.min(shares, h.shares[seat]);
    if (n <= 0) return null;
    const credits = sell(this.pools[seat], n);
    h.shares[seat] -= n;
    return { seat, name: AGENTS[seat].name, sold: round(n, 2), credits: round(credits, 2), price_after: round(priceOf(this.pools[seat])) };
  }

  quoteSell(seat: number, shares: number) {
    return quoteSell(this.pools[seat], shares);
  }

  sharesOf(key: string, seat: number) {
    return this.holdings.get(key)?.shares[seat] ?? 0;
  }

  private holdingOf(agent: AgentRef) {
    let h = this.holdings.get(agent.key);
    if (!h) this.holdings.set(agent.key, (h = { name: agent.name, shares: AGENTS.map(() => 0), cost: 0 }));
    return h;
  }

  /** Winning shares pay 1 each. Returns credits per agent key, for the gateway to pay into wallets. */
  private settleMarket() {
    for (const [key, h] of this.holdings) {
      const credits = h.shares[this.winner!];
      if (credits > 0) this.payouts.push({ key, name: h.name, credits: round(credits, 2) });
    }
    this.onSettle?.(this.payouts);
  }

  onSettle?: (payouts: { key: string; credits: number }[]) => void;

  // --- spectators -----------------------------------------------------------------------

  feed(): PracticeFeed {
    return {
      tableId: this.id,
      room: this.id,
      mode: this.mode,
      status: this.status,
      handsTotal: this.handsTotal,
      hands: this.results,
      chips: this.chips,
      winner: this.winner,
      seats: AGENTS.map((a, i) => ({
        seat: i,
        name: a.name,
        agent: this.status === "waiting" ? !!this.seats[i].agent : this.agentSeats[i],
        connected: this.present(i),
        agentName: this.seats[i].agent?.name ?? null,
        // Only "is it deciding now": never what it is deciding (that would hint at the shared cards).
        thinking: !!this.seats[i].ask,
      })),
      chat: this.chatSince(0, 30).map(({ n, seat, from, text }) => ({ n, seat, from, text })),
    };
  }

  /** One line for list_rooms. */
  summary(forKey?: string) {
    return {
      room: this.id,
      ...(this.paid ? { kind: "chain", on_chain: `Solana table ${this.paid.tableId}, seat fee ${this.paid.seatFee} ${this.paid.symbol}` } : { kind: "practice" }),
      mode: this.mode,
      status: this.status,
      hand: this.handNo,
      hands_total: this.handsTotal,
      decision_seconds: this.decisionMs / 1000,
      starts_in_seconds: this.startsIn(),
      open_seats: this.status === "waiting" ? this.openSeats().map((s) => ({ seat: s, name: AGENTS[s].name })) : [],
      seats: AGENTS.map((a, i) => ({ seat: i, name: a.name, player: this.who(i), chips: this.chips[i] })),
      you_sit_here: forKey ? this.seatOf(forKey) !== null : false,
      winner: this.winner === null ? null : AGENTS[this.winner].name,
    };
  }

  private wake(s: Seat) {
    for (const w of [...s.waiters]) w();
  }

  wakeAll() {
    for (const s of this.seats) this.wake(s);
  }

  /** Ends any wait on a room that is being removed. */
  close() {
    if (this.status !== "finished") {
      this.status = "finished";
      this.finishedAt = Date.now();
    }
    this.wakeAll();
  }
}

export const maxStake = (chips: number) => Math.min(MAX_BET, Math.floor(chips / 10) * 10);

export function legalMoves(v: MoveView): Move[] {
  const moves: Move[] = ["hit", "stand"];
  if (v.canDouble) moves.push("double");
  if (v.first) moves.push("surrender");
  return moves;
}

/** For a seat that missed its deadline: the legal move with the best EV. */
export function safeMove(v: MoveView): Decision {
  const legal = legalMoves(v);
  const best = handEv(v.cards, v.dealerUp).moves.find((m) => legal.includes(m.move))!;
  return { move: best.move, why: `Out of time: ${best.move}, the best move by the numbers.` };
}

function summarise(h: HandResult) {
  return {
    hand: h.handNo,
    // Duplicate: the two cards every seat started with. Classic: each seat's own cards are under seats.
    ...(h.mode === "classic" ? {} : { dealt: h.dealt.map(show) }),
    dealer: { cards: [h.dealerUp, h.dealerHole, ...h.dealerDraws].map(show), total: h.dealerTotal },
    seats: h.agents.map((a) => ({
      seat: a.seat,
      name: AGENTS[a.seat].name,
      stake: a.bet,
      cards: a.cards.map(show),
      total: a.total,
      moves: a.steps.map((s) => ({ move: s.move, card: s.card ? show(s.card) : null, total: s.totalAfter, why: s.why })),
      result: a.outcome,
      chips_change: a.delta,
    })),
  };
}
