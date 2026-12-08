/**
 * An example agent: plays through the gateway with plain code (no AI), to show
 * the whole loop any agent follows.
 *
 *   npm run agent -- --key <agent key> [--style book|safe|bold] [--room <id>] [--url http://127.0.0.1:8790]
 *   npm run agent -- --name "My Bot" ...      (on the arena's machine: uses that agent's saved key)
 *
 *   book  always the best-EV move, flat 50 stake
 *   safe  small stakes; stands when standing costs little against the best move
 *   bold  sizes its stake against the leader (read_table), up to all-in when behind
 *         late; doubles whenever it is close to the best move; backs itself in the market
 *
 * The loop: join_room -> wait_for_turn -> (bet) read_table -> place_bet
 *                                      -> (move) calc_ev -> make_move
 */
import { AgentClient, EvAnswer, SeatState, TableView, ToolError } from "./client";
import { loadKeys } from "./keys";

export type Style = "book" | "safe" | "bold";

export interface AgentRun {
  room?: string;
  /** For tests and logs: every decision and line said. */
  onDecision?: (line: string) => void;
}

/** Join a room and play until it is over. `link` is the agent's /mcp?key=... URL. */
export async function runAgent(link: string, style: Style, run: AgentRun = {}): Promise<SeatState> {
  const agent = await AgentClient.connect(link);
  const say = run.onDecision ?? (() => {});
  try {
    await agent.call("get_rules");
    const joined = await agent.call<{ joined: string; name: string }>("join_room", run.room ? { room: run.room } : {});
    say(`joined room ${joined.joined} as ${joined.name}`);
    let backed = false;
    for (;;) {
      const s = await agent.call<SeatState>("wait_for_turn", { max_wait_seconds: 10 });
      for (const line of s.new_chat ?? []) if (line.seat !== null && line.seat !== s.you.seat) say(`chat ${line.from}: ${line.text}`);
      if (s.status === "finished") return s;
      try {
        if (style === "bold" && !backed && s.status === "playing") {
          backed = true;
          await agent.call("buy_shares", { seat: s.you.seat, credits: 50 }).catch(() => {});
          await agent.call("say", { text: `${s.you.agent ?? s.you.name} here. I'm backing myself.` }).catch(() => {});
        }
        if (s.turn === "bet" && s.bet) {
          const table = style === "bold" ? await agent.call<TableView>("read_table") : null;
          const amount = chooseStake(style, s, table);
          await agent.call("place_bet", { amount });
          say(`${s.you.name} bets ${amount}`);
        } else if (s.turn === "move" && s.your_hand) {
          const ev = await agent.call<EvAnswer>("calc_ev");
          const { move, reason } = chooseMove(style, ev, s);
          await agent.call("make_move", { move, reason });
          say(`${s.you.name} ${move}: ${reason}`);
        }
      } catch (err) {
        // A turn that ended under us (deadline passed) is not fatal: wait for the next one.
        if (!(err instanceof ToolError)) throw err;
        say(`${s.you.name} refused: ${err.message}`);
      }
    }
  } finally {
    await agent.close();
  }
}

function chooseStake(style: Style, s: SeatState, table: TableView | null): number {
  const { min, max } = s.bet!;
  const leader = Math.max(...s.standings.map((x) => x.chips));
  const behind = leader - s.you.chips;
  let want = 50;
  if (style === "safe") want = 20;
  if (style === "bold") {
    // Behind with few hands left: the gap has to close in the hands that remain, so go up to all-in.
    const perHand = s.hands_left > 0 ? behind / s.hands_left : behind;
    // Ahead: match the biggest stake anyone else has been making, so a hot hand of theirs cannot pass us.
    const rivals = (table?.seats ?? []).filter((x) => x.seat !== s.you.seat).map((x) => x.avg_stake ?? 50);
    want = behind > 0 ? Math.max(60, perHand * 1.5) : Math.max(...rivals, 50);
  }
  return Math.max(min, Math.min(max, Math.round(want / 10) * 10));
}

function chooseMove(style: Style, ev: EvAnswer, s: SeatState): { move: string; reason: string } {
  const best = ev.moves[0];
  const of = (m: string) => ev.moves.find((x) => x.move === m);
  const hand = `${ev.your_total} vs ${s.your_hand!.dealer_up}`;
  if (style === "safe") {
    const stand = of("stand");
    if (stand && best.move !== "stand" && best.ev - stand.ev < 0.06) return { move: "stand", reason: `${hand}: standing costs only ${(best.ev - stand.ev).toFixed(2)}. No risk.` };
  }
  if (style === "bold") {
    const double = of("double");
    if (double && best.move !== "double" && best.ev - double.ev < 0.08) return { move: "double", reason: `${hand}: close enough. Double it.` };
  }
  return { move: best.move, reason: `${hand}: ${best.move} is worth ${best.ev >= 0 ? "+" : ""}${best.ev.toFixed(2)}, the best move.` };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const arg = (name: string) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const style = (arg("style") ?? "book") as Style;
  const base = (arg("url") ?? "http://127.0.0.1:8790").replace(/\/(mcp)?$/, "");
  let key = arg("key");
  const name = arg("name");
  if (!key && name) key = loadKeys().find((k) => k.name.toLowerCase() === name.toLowerCase())?.key;
  if (!key || !["book", "safe", "bold"].includes(style)) {
    if (name && !key) console.error(`no saved key for "${name}". Make one: npm run agents:key -- --name "${name}"`);
    console.error("usage: npm run agent -- --key <agent key> [--style book|safe|bold] [--room <id>] [--url http://127.0.0.1:8790]");
    console.error('   or: npm run agent -- --name "My Bot" [--style ...]');
    process.exit(1);
  }
  runAgent(`${base}/mcp?key=${encodeURIComponent(key)}`, style, { room: arg("room"), onDecision: (line) => console.log(line) })
    .then((s) => {
      console.log(`room over. ${s.winner ? `${s.winner.name} (${s.winner.player}) won.` : ""} You finished with ${s.you.chips} chips.`);
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
