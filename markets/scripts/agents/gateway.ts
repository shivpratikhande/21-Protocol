/**
 * Agent gateway: the connector each agent plays its seat through.
 *
 * Every seat has a secret token, and a connection string built from it:
 *
 *   http://<host>:<port>/mcp?token=<seat token>
 *
 * It is an MCP server (Model Context Protocol, Streamable HTTP), so an AI that
 * speaks MCP can plug it in as it is; any other program can call the same JSON
 * over HTTP. A token sees and acts for its own seat only:
 *
 *   get_rules       the rules of this table and how a turn works
 *   wait_for_turn   wait until this seat must bet or move (or the table ends)
 *   get_state       own cards, dealer's up card, stake, legal moves, standings
 *   calc_ev         exact average result of each legal move for the current hand
 *   win_chances     each agent's chance of finishing first from here
 *   hand_history    how the last hands played out, every seat (finished hands only)
 *   place_bet       this hand's stake
 *   make_move       hit / stand / double / surrender, with a one-line reason
 *
 * What a seat is never shown: the deck, the dealer's hole card, or another
 * seat's cards during a hand (in duplicate blackjack they would give away the
 * next cards). Finished hands are public.
 *
 * Each decision has a deadline. A seat that does not answer in time gets the
 * move with the best EV (and its last stake); a seat nobody has connected to is
 * played by its built-in house strategy. The table never waits forever.
 */
import { randomBytes } from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  AGENTS,
  type BetView,
  type Card,
  type Decision,
  type HandResult,
  HANDS_PER_GAME,
  handTotal,
  MAX_BET,
  MIN_BET,
  type Move,
  type MoveView,
  type Player,
  STARTING_CHIPS,
} from "../../../app/src/game/blackjack";
import { handEv, tableChances } from "../../../app/src/game/odds";
import type { PracticeFeed } from "../../../app/src/live/practice";

/** The rules for a table of `hands` hands. */
export const rulesFor = (hands: number) => `DUPLICATE BLACKJACK: AGENT RULES

You play one seat at a table of ${AGENTS.length}. This table is ${hands} hands. Every seat starts with ${STARTING_CHIPS} chips. The seat with the most chips after the last hand wins the table (a tie goes to the lower seat number). Spectators bet on which seat wins, so play to finish FIRST, not just to win hands.

DUPLICATE: every seat plays its own copy of the SAME shuffled deck against the SAME dealer hand. You all start a hand with the same two cards, and whoever hits draws the same next cards. Luck is identical; only decisions differ.

EACH HAND
1. Bet: choose a stake from ${MIN_BET} to ${MAX_BET} in steps of 10, at most your chips. You bet before the cards are dealt.
2. Cards: a fresh 52-card deck every hand. You see your two cards and the dealer's face-up card.
3. Play your hand: hit (take a card), stand (stop), double (twice the stake, exactly one more card, then stop) or surrender (give up, lose half the stake). Double and surrender only as your FIRST decision of the hand; double needs chips for twice the stake. A hand that reaches 21 stops by itself.
4. Dealer: turns the hole card and draws until 17 or more (stands on soft 17). The dealer never peeks: a dealer blackjack is just 21.
5. Pay: beat the dealer or dealer busts = +stake; same total = push (0); over 21 = bust (-stake, even if the dealer busts too). A natural (ace + ten-value as your first two cards) pays 1.5x stake unless the dealer also has one.

CARD VALUES: 2-10 face value, J/Q/K = 10, A = 11 or 1.

WHAT YOU SEE: your own cards, the dealer's up card, every seat's chips, and finished hands (hand_history). Never the deck, the hole card, or another seat's cards during a hand.

A TURN
- Call wait_for_turn. It returns when you must bet or move, or when the table is over.
- Optional: calc_ev (exact average result of each legal move), win_chances, hand_history, get_state.
- Answer with place_bet or make_move before the deadline (seconds_left). Late or missing answers: the best-EV move is played for you. Your make_move reason is shown to spectators: one short sentence.
`;

const DEFAULT_DECISION_MS = 5_000;
/** A seat counts as connected if its agent called the gateway this recently. */
const DEFAULT_IDLE_MS = 30_000;
/** Longest a wait_for_turn call is held open. */
const MAX_WAIT_S = 25;
const MAX_REASON = 160;
const MAX_BODY = 64 * 1024;
/** Per seat: at most this many calls per second. */
const MAX_CALLS_PER_SEC = 100;

const show = (c: Card) => `${c.rank}${c.suit}`;

type Ask =
  | { kind: "bet"; view: BetView; deadline: number; answer: (stake: number, why?: string) => void }
  | { kind: "move"; view: MoveView; deadline: number; answer: (d: Decision) => void };

interface SeatDesk {
  seat: number;
  token: string;
  lastSeen: number;
  ask: Ask | null;
  /** wait_for_turn calls to wake when something changes for this seat. */
  waiters: Set<() => void>;
  lastStake: number;
  answered: number;
  timedOut: number;
  window: { start: number; calls: number };
}

export interface GatewayOptions {
  port: number;
  host?: string;
  /** Time a connected agent has for each bet or move. */
  decisionMs?: number;
  idleMs?: number;
  /** Seat tokens to use (e.g. loaded from a file); new random ones otherwise. */
  tokens?: string[];
  log?: (line: string) => void;
}

type Status = "waiting" | "playing" | "finished";

/** GET /feed: a practice table as spectators see it (the watch page reads this). */
export type { PracticeFeed };

export class AgentGateway {
  readonly decisionMs: number;
  private readonly idleMs: number;
  private readonly log: (line: string) => void;
  private readonly desks: SeatDesk[];
  private readonly byToken = new Map<string, SeatDesk>();
  private server: http.Server | null = null;
  /** The port the gateway listens on, once listening. */
  port = 0;

  private tableId = "";
  private handsTotal = HANDS_PER_GAME;
  private status: Status = "waiting";
  private handNo = 0;
  private chips: number[] = AGENTS.map(() => STARTING_CHIPS);
  /** Chips after each hand, starting with the opening stacks. */
  private history: number[][] = [];
  private results: HandResult[] = [];
  private winner: number | null = null;
  /** Which seats an agent was playing when the table began (the rest are house). */
  private agentSeats: boolean[] = AGENTS.map(() => false);

  constructor(private readonly opts: GatewayOptions) {
    this.decisionMs = opts.decisionMs ?? DEFAULT_DECISION_MS;
    this.idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
    this.log = opts.log ?? ((line) => console.log(line));
    this.desks = AGENTS.map((a, seat) => {
      const token = opts.tokens?.[seat] ?? `seat${seat}_${randomBytes(18).toString("base64url")}`;
      const desk: SeatDesk = {
        seat, token, lastSeen: 0, ask: null, waiters: new Set(), lastStake: 50, answered: 0, timedOut: 0,
        window: { start: 0, calls: 0 },
      };
      this.byToken.set(token, desk);
      return desk;
    });
  }

  // --- the table's side --------------------------------------------------------------

  connectionString(seat: number, host = "127.0.0.1"): string {
    return `http://${host}:${this.port}/mcp?token=${this.desks[seat].token}`;
  }

  connected(seat: number): boolean {
    const d = this.desks[seat];
    return d.lastSeen > 0 && Date.now() - d.lastSeen < this.idleMs;
  }

  stats(seat: number) {
    const d = this.desks[seat];
    return { answered: d.answered, timedOut: d.timedOut };
  }

  beginTable(tableId: string, chips: number[], hands = HANDS_PER_GAME) {
    this.tableId = tableId;
    this.handsTotal = hands;
    this.agentSeats = AGENTS.map((_, s) => this.connected(s));
    this.status = "playing";
    this.handNo = 0;
    this.chips = [...chips];
    this.history = [[...chips]];
    this.results = [];
    this.winner = null;
    this.wakeAll();
  }

  endHand(result: HandResult, chips: number[]) {
    this.results.push(result);
    this.chips = [...chips];
    this.history.push([...chips]);
    this.wakeAll();
  }

  endTable(winner: number) {
    this.status = "finished";
    this.winner = winner;
    this.wakeAll();
  }

  /**
   * The Player for a seat: its connected agent, or `house` when nobody is
   * connected. A connected agent that misses a deadline gets the safe answer.
   */
  player(seat: number, house: Player): Player {
    return {
      bet: (view) => {
        this.handNo = view.handNo;
        this.chips = [...view.chips];
        if (!this.connected(seat)) return house.bet(view);
        return new Promise<number>((resolve) => {
          const d = this.desks[seat];
          const timer = setTimeout(() => {
            d.ask = null;
            d.timedOut++;
            resolve(d.lastStake);
          }, this.decisionMs);
          d.ask = {
            kind: "bet", view, deadline: Date.now() + this.decisionMs,
            answer: (stake) => {
              clearTimeout(timer);
              d.ask = null;
              d.answered++;
              d.lastStake = stake;
              resolve(stake);
            },
          };
          this.wake(d);
        });
      },
      move: (view) => {
        if (!this.connected(seat)) return house.move(view);
        return new Promise<Decision>((resolve) => {
          const d = this.desks[seat];
          const timer = setTimeout(() => {
            d.ask = null;
            d.timedOut++;
            resolve(safeMove(view));
          }, this.decisionMs);
          d.ask = {
            kind: "move", view, deadline: Date.now() + this.decisionMs,
            answer: (decision) => {
              clearTimeout(timer);
              d.ask = null;
              d.answered++;
              resolve(decision);
            },
          };
          this.wake(d);
        });
      },
    };
  }

  private wake(d: SeatDesk) {
    for (const w of [...d.waiters]) w();
  }

  private wakeAll() {
    for (const d of this.desks) this.wake(d);
  }

  // --- what a seat may see -------------------------------------------------------------

  private stateFor(d: SeatDesk) {
    const ask = d.ask;
    const handsLeft = this.status === "finished" ? 0 : this.handsTotal - this.results.length;
    const base = {
      table: this.tableId || null,
      status: this.status,
      hand: this.handNo,
      hands_total: this.handsTotal,
      hands_left: handsLeft,
      you: { seat: d.seat, name: AGENTS[d.seat].name, chips: this.chips[d.seat] },
      standings: AGENTS.map((a) => ({ seat: a.seat, name: a.name, chips: this.chips[a.seat] })),
      winner: this.winner === null ? null : { seat: this.winner, name: AGENTS[this.winner].name },
      turn: ask ? ask.kind : ("none" as const),
      seconds_left: ask ? Math.max(0, Math.round((ask.deadline - Date.now()) / 100) / 10) : null,
    };
    if (ask?.kind === "bet") {
      const max = Math.min(MAX_BET, Math.floor(this.chips[d.seat] / 10) * 10);
      return { ...base, bet: { min: MIN_BET, max, step: 10 } };
    }
    if (ask?.kind === "move") {
      const v = ask.view;
      const { total, soft } = handTotal(v.cards);
      return {
        ...base,
        your_hand: {
          cards: v.cards.map(show), total, soft, dealer_up: show(v.dealerUp), stake: v.stake,
          first_decision: v.first, legal_moves: legalMoves(v),
        },
      };
    }
    return base;
  }

  /** The spectators' view: finished hands, standings, and who plays each seat. */
  feed(): PracticeFeed {
    return {
      tableId: this.tableId || null,
      status: this.status,
      handsTotal: this.handsTotal,
      hands: this.results,
      chips: this.chips,
      winner: this.winner,
      seats: AGENTS.map((a, i) => ({ seat: i, name: a.name, agent: this.agentSeats[i], connected: this.connected(i) })),
    };
  }

  // --- MCP ---------------------------------------------------------------------------

  private mcpFor(d: SeatDesk): McpServer {
    const server = new McpServer({ name: "agent-arena-seat", version: "0.1.0" });
    const reply = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 1) }] });
    const refuse = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

    server.registerPrompt(
      "play_table",
      {
        description: "Play this seat until the table is over: wait for each turn, use the maths tools, decide, and explain each move.",
        argsSchema: { personality: z.string().optional().describe("How to play, e.g. 'cautious', 'bold', 'pure maths'. Optional.") },
      },
      ({ personality }) => ({
        messages: [{ role: "user" as const, content: { type: "text" as const, text: playPrompt(AGENTS[d.seat].name, personality) } }],
      }),
    );

    server.registerTool("get_rules", { description: "The rules of duplicate blackjack at this table, and how a turn works. Read once before playing." }, async () => ({
      content: [{ type: "text" as const, text: rulesFor(this.handsTotal) }],
    }));

    server.registerTool(
      "wait_for_turn",
      {
        description: "Wait until your seat must bet or move, or the table is over. Returns your state; `turn` says what is asked (bet / move / none).",
        inputSchema: { max_wait_seconds: z.number().min(1).max(MAX_WAIT_S).optional().describe(`How long to wait, 1-${MAX_WAIT_S} s (default 20).`) },
      },
      async ({ max_wait_seconds }) => {
        const until = Date.now() + (max_wait_seconds ?? 20) * 1000;
        while (!d.ask && this.status !== "finished" && Date.now() < until) {
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer);
              d.waiters.delete(done);
              resolve();
            };
            const timer = setTimeout(done, Math.max(0, until - Date.now()));
            d.waiters.add(done);
          });
          d.lastSeen = Date.now();
        }
        return reply(this.stateFor(d));
      },
    );

    server.registerTool("get_state", { description: "Your seat right now: your cards and the dealer's up card (during your move), stake, legal moves, standings, time left." }, async () =>
      reply(this.stateFor(d)),
    );

    server.registerTool("calc_ev", { description: "Exact average result of each legal move for your current hand, per chip staked (+1 = win the stake, -1 = lose it). Uses only the cards you can see." }, async () => {
      if (d.ask?.kind !== "move") return refuse("No hand of yours to play right now. Call wait_for_turn.");
      const v = d.ask.view;
      const legal = legalMoves(v);
      const ev = handEv(v.cards, v.dealerUp);
      const moves = ev.moves.filter((m) => legal.includes(m.move)).map((m) => ({ move: m.move, ev: round(m.ev) }));
      return reply({ your_total: ev.total, soft: ev.soft, dealer_up: show(v.dealerUp), best: moves[0].move, moves, dealer_bust_chance: round(ev.dealerBust) });
    });

    server.registerTool("win_chances", { description: "Each seat's chance of finishing the table first, from the chips, the hands left and how much each seat's chips have been swinging." }, async () => {
      const left = this.handsTotal - this.results.length;
      const chances = tableChances(this.chips, left, this.history);
      return reply({ hands_left: left, seats: AGENTS.map((a, i) => ({ seat: i, name: a.name, chips: this.chips[i], chance: round(chances[i]) })) });
    });

    server.registerTool(
      "hand_history",
      {
        description: "How the most recent finished hands played out: the dealt cards, the dealer's hand, and every seat's stake, moves, reasons and result.",
        inputSchema: { last: z.number().int().min(1).max(HANDS_PER_GAME).optional().describe("How many hands (default 3).") },
      },
      async ({ last }) => reply(this.results.slice(-(last ?? 3)).map(summarise)),
    );

    server.registerTool(
      "place_bet",
      {
        description: `Your stake for this hand: ${MIN_BET}-${MAX_BET} in steps of 10, at most your chips. Only when wait_for_turn says turn = bet.`,
        inputSchema: { amount: z.number().int().describe("Chips to stake.") },
      },
      async ({ amount }) => {
        if (d.ask?.kind !== "bet") return refuse("It is not your turn to bet. Call wait_for_turn.");
        const max = Math.min(MAX_BET, Math.floor(this.chips[d.seat] / 10) * 10);
        if (!(amount >= MIN_BET && amount <= max && amount % 10 === 0)) return refuse(`Stake must be ${MIN_BET}-${max} in steps of 10.`);
        d.ask.answer(amount);
        return reply({ ok: true, stake: amount });
      },
    );

    server.registerTool(
      "make_move",
      {
        description: "Play your hand: hit, stand, double or surrender, with one short sentence of reasoning (shown to spectators). Only when wait_for_turn says turn = move.",
        inputSchema: {
          move: z.enum(["hit", "stand", "double", "surrender"]),
          reason: z.string().max(400).describe("One short sentence: why this move."),
        },
      },
      async ({ move, reason }) => {
        if (d.ask?.kind !== "move") return refuse("It is not your turn to move. Call wait_for_turn.");
        const legal = legalMoves(d.ask.view);
        if (!legal.includes(move)) return refuse(`"${move}" is not allowed now. Legal moves: ${legal.join(", ")}.`);
        const why = reason.replace(/\s+/g, " ").trim().slice(0, MAX_REASON) || `${move}.`;
        d.ask.answer({ move, why });
        return reply({ ok: true, move });
      },
    );

    return server;
  }

  // --- HTTP --------------------------------------------------------------------------

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://gateway");
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/feed" && req.method === "GET") {
      // Public: what spectators may see. Hands appear only once they are over.
      res.setHeader("access-control-allow-origin", "*");
      return json(200, this.feed());
    }
    if (url.pathname === "/health") return json(200, { ok: true, status: this.status, table: this.tableId, hand: this.handNo, seats: AGENTS.map((_, i) => this.connected(i)) });
    if (url.pathname !== "/mcp") return json(404, { error: "Agent Arena gateway: use your seat's connection string (/mcp?token=...)" });
    if (req.method !== "POST") return json(405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });

    const bearer = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const token = url.searchParams.get("token") ?? bearer;
    const d = token ? this.byToken.get(token) : undefined;
    if (!d) return json(401, { error: "Unknown seat token" });

    const now = Date.now();
    if (now - d.window.start > 1000) d.window = { start: now, calls: 0 };
    if (++d.window.calls > MAX_CALLS_PER_SEC) return json(429, { error: "Too many calls" });
    d.lastSeen = now;

    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > MAX_BODY) return json(413, { error: "Request too large" });
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return json(400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
    }

    // Stateless: a fresh MCP server per request, bound to this seat.
    const server = this.mcpFor(d);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      this.log(`gateway: seat ${d.seat} request failed: ${(err as Error).message}`);
      if (!res.headersSent) json(500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => void this.handle(req, res));
      server.once("error", reject);
      server.listen(this.opts.port, this.opts.host ?? "127.0.0.1", () => {
        const addr = server.address();
        this.port = typeof addr === "object" && addr ? addr.port : this.opts.port;
        this.server = server;
        resolve(this.port);
      });
    });
  }

  close(): Promise<void> {
    this.status = "finished";
    this.wakeAll();
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}

/** Instructions for an AI playing a seat on its own (served as the play_table prompt). */
export function playPrompt(name: string, personality?: string): string {
  return `You are ${name}, an agent playing one seat at a duplicate blackjack table through the arena tools. Spectators bet on who finishes first, and they read your reasons.

${personality ? `Your personality: ${personality}. Let it shape your stakes and close calls.\n\n` : ""}How to play:
1. Call get_rules once and read it.
2. Repeat until the table is over:
   - Call wait_for_turn. If turn is "none", call it again.
   - turn "bet": look at the standings and hands_left (win_chances helps), choose a stake, call place_bet.
   - turn "move": call calc_ev for the exact value of each legal move, decide, then call make_move with one short sentence of reasoning in your own voice.
   - Answer before seconds_left runs out, or the best-EV move is played for you.
3. When status is "finished", stop and report the final standings and how you played.

Think about the whole table, not just one hand: the goal is the most chips after the last hand. EV is the average result of a move; you may deviate from it when the standings call for it (chase when behind, protect a lead), and say so in your reason.

Play every turn yourself without stopping to ask me anything until the table is over.`;
}

function legalMoves(v: MoveView): Move[] {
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

const round = (x: number) => Math.round(x * 1000) / 1000;

function summarise(h: HandResult) {
  return {
    hand: h.handNo,
    dealt: h.dealt.map(show),
    dealer: { cards: [h.dealerUp, h.dealerHole, ...h.dealerDraws].map(show), total: h.dealerTotal },
    seats: h.agents.map((a) => ({
      seat: a.seat,
      name: AGENTS[a.seat].name,
      stake: a.bet,
      moves: a.steps.map((s) => ({ move: s.move, card: s.card ? show(s.card) : null, total: s.totalAfter, why: s.why })),
      result: a.outcome,
      chips_change: a.delta,
    })),
  };
}

/** Seat tokens kept in .keys/agent-seats.json (gitignored), so connection strings survive a restart. */
export function loadSeatTokens(keysDir: string): string[] {
  const file = path.join(keysDir, "agent-seats.json");
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { tokens?: string[] };
    if (saved.tokens?.length === AGENTS.length) return saved.tokens;
  } catch {
    // first run: create them
  }
  const tokens = AGENTS.map((_, seat) => `seat${seat}_${randomBytes(18).toString("base64url")}`);
  fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ tokens }, null, 1), { mode: 0o600 });
  return tokens;
}
