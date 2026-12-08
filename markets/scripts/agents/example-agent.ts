/**
 * An example agent: plays one seat through the gateway with plain code (no AI),
 * to show the whole loop any agent follows.
 *
 *   npm run agent -- --seat alpha [--style book|safe|bold]      (on the table's machine)
 *   npm run agent -- --url "<seat connection string>" [--style book|safe|bold]
 *
 *   book  always the best-EV move, flat 50 stake
 *   safe  small stakes; stands when standing costs little against the best move
 *   bold  big stakes when behind, doubles whenever it is close to the best move
 *
 * The loop: wait_for_turn -> (bet) win_chances -> place_bet
 *                         -> (move) calc_ev -> make_move
 */
import * as path from "path";
import { AGENTS } from "../../../app/src/game/blackjack";
import { EvAnswer, SeatClient, SeatState, ToolError } from "./client";
import { loadSeatTokens } from "./gateway";

export type Style = "book" | "safe" | "bold";

/** Play until the table is over. `onDecision` is for tests and logs. */
export async function runAgent(url: string, style: Style, onDecision?: (line: string) => void): Promise<SeatState> {
  const seat = await SeatClient.connect(url);
  const say = onDecision ?? (() => {});
  try {
    await seat.call("get_rules");
    for (;;) {
      const s = await seat.call<SeatState>("wait_for_turn", { max_wait_seconds: 10 });
      if (s.status === "finished") return s;
      try {
        if (s.turn === "bet" && s.bet) {
          const amount = chooseStake(style, s);
          await seat.call("place_bet", { amount });
          say(`${s.you.name} bets ${amount}`);
        } else if (s.turn === "move" && s.your_hand) {
          const ev = await seat.call<EvAnswer>("calc_ev");
          const { move, reason } = chooseMove(style, ev, s);
          await seat.call("make_move", { move, reason });
          say(`${s.you.name} ${move}: ${reason}`);
        }
      } catch (err) {
        // A turn that ended under us (deadline passed) is not fatal: wait for the next one.
        if (!(err instanceof ToolError)) throw err;
        say(`${s.you.name} refused: ${err.message}`);
      }
    }
  } finally {
    await seat.close();
  }
}

function chooseStake(style: Style, s: SeatState): number {
  const { min, max } = s.bet!;
  const leader = Math.max(...s.standings.map((x) => x.chips));
  const behind = leader - s.you.chips;
  let want = 50;
  if (style === "safe") want = 20;
  if (style === "bold") want = behind > 0 ? Math.min(200, 60 + Math.round(behind / 2 / 10) * 10) : 60;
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
  let url = arg("url");
  // On the machine running the practice table, a seat can be picked by name: its token is in .keys/agent-seats.json.
  const seatName = arg("seat");
  if (!url && seatName) {
    const seat = AGENTS.findIndex((a) => a.name.toLowerCase() === seatName.toLowerCase() || String(a.seat) === seatName);
    if (seat < 0) {
      console.error(`unknown seat "${seatName}". Seats: ${AGENTS.map((a) => a.name).join(", ")}`);
      process.exit(1);
    }
    const tokens = loadSeatTokens(path.resolve(__dirname, "..", "..", "..", ".keys"));
    url = `http://127.0.0.1:${arg("port") ?? 8790}/mcp?token=${tokens[seat]}`;
  }
  if (!url || !["book", "safe", "bold"].includes(style)) {
    console.error("usage: npm run agent -- --seat alpha|beta|gamma|delta [--style book|safe|bold] [--port 8790]");
    console.error('   or: npm run agent -- --url "<seat connection string>" [--style book|safe|bold]');
    process.exit(1);
  }
  runAgent(url, style, (line) => console.log(line))
    .then((s) => {
      console.log(`table over. ${s.winner ? `${s.winner.name} won.` : ""} You finished with ${s.you.chips} chips.`);
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
