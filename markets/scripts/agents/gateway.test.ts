/**
 * End-to-end check of the agent gateway: a real table over HTTP/MCP on this
 * machine. About 30 seconds; no network beyond localhost.
 *
 *   npm run test:agents
 *
 * Seats: Alpha = example agent (book), Beta = a probe that tries to break the
 * rules and misses deadlines on purpose, Gamma = example agent (bold), Delta =
 * nobody connected, so the house plays it.
 */
import { AGENTS } from "../../../app/src/game/blackjack";
import { SeatClient, SeatState, ToolError } from "./client";
import { runAgent } from "./example-agent";
import { AgentGateway } from "./gateway";
import { runPracticeTable } from "./table";

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
};
const refused = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (err) {
    return err instanceof ToolError ? err.message : `unexpected: ${(err as Error).message}`;
  }
};

const HANDS = 6;

async function probe(url: string, notes: Record<string, unknown>) {
  const seat = await SeatClient.connect(url);
  notes.tools = await seat.tools();
  notes.prompts = await seat.prompts();
  notes.rules = await seat.call<string>("get_rules");
  notes.evBeforeTurn = await refused(seat.call("calc_ev"));
  notes.moveBeforeTurn = await refused(seat.call("make_move", { move: "stand", reason: "x" }));
  notes.betBeforeTurn = await refused(seat.call("place_bet", { amount: 50 }));

  let movesThisHand = 0;
  for (;;) {
    const s = await seat.call<SeatState>("wait_for_turn", { max_wait_seconds: 10 });
    if (s.status === "finished") {
      notes.final = s;
      break;
    }
    if (s.hand === 2) {
      // Miss every deadline in hand 2: the gateway must play for this seat.
      await new Promise((r) => setTimeout(r, 1700));
      continue;
    }
    if (s.turn === "bet") {
      movesThisHand = 0;
      if (s.hand === 1) {
        notes.badStep = await refused(seat.call("place_bet", { amount: 15 }));
        notes.badMax = await refused(seat.call("place_bet", { amount: 5000 }));
      }
      if (s.hand === 3 && !notes.historyAfterHand2) notes.historyAfterHand2 = await seat.call("hand_history", { last: 2 });
      // A turn can close under us right after the deliberately missed hand: carry on, as any agent should.
      await seat.call("place_bet", { amount: 30 }).catch((e) => { if (!(e instanceof ToolError)) throw e; });
    } else if (s.turn === "move" && s.your_hand) {
      if (s.hand === 1 && movesThisHand === 0) notes.firstMoveState = s;
      if (movesThisHand > 0 && !notes.lateSurrender) notes.lateSurrender = await refused(seat.call("make_move", { move: "surrender", reason: "too late" }));
      const ev = await seat.call<{ best: string; moves: { move: string }[] }>("calc_ev");
      if (!notes.evMoves) notes.evMoves = ev.moves.map((m) => m.move);
      // Hit low totals so the probe sees a second decision in a hand.
      const move = s.your_hand.total <= 11 || (s.your_hand.total < 17 && movesThisHand === 0) ? "hit" : ev.best === "hit" ? "hit" : "stand";
      await seat.call("make_move", { move, reason: `probe ${move}` }).catch((e) => { if (!(e instanceof ToolError)) throw e; });
      movesThisHand++;
    }
  }
  await seat.close();
}

(async () => {
  const t0 = Date.now();
  const gateway = new AgentGateway({ port: 0, decisionMs: 1500, log: () => {} });
  const port = await gateway.listen();
  const base = `http://127.0.0.1:${port}`;

  // --- door checks -----------------------------------------------------------------
  const bad = await fetch(`${base}/mcp?token=not-a-seat`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  check("unknown token is turned away", bad.status === 401, `HTTP ${bad.status}`);
  const get = await fetch(gateway.connectionString(0), { method: "GET" });
  check("only POST is accepted", get.status === 405, `HTTP ${get.status}`);
  const health = (await (await fetch(`${base}/health`)).json()) as { ok: boolean };
  check("health endpoint answers", health.ok === true);

  // --- a table with two example agents, a probe and an empty seat ---------------------------
  const said: string[] = [];
  const notes: Record<string, unknown> = {};
  const agents = Promise.all([
    runAgent(gateway.connectionString(0), "book", (l) => said.push(l)),
    probe(gateway.connectionString(1), notes),
    runAgent(gateway.connectionString(2), "bold", (l) => said.push(l)),
  ]);
  const table = runPracticeTable({ gateway, hands: HANDS, lobbyMs: 8000, pauseMs: 300, seed: 4242, log: () => {} });
  const [result, played] = await Promise.all([table, agents]);
  const finals = [played[0], played[2], notes.final as SeatState];

  // --- what the agents saw ---------------------------------------------------------
  const tools = notes.tools as string[];
  check("agents see every tool", ["get_rules", "wait_for_turn", "get_state", "calc_ev", "win_chances", "hand_history", "place_bet", "make_move"].every((t) => tools.includes(t)), tools.join(", "));
  check("an AI gets a ready play_table prompt", (notes.prompts as string[]).includes("play_table"), (notes.prompts as string[]).join(", "));
  check("rules are readable", typeof notes.rules === "string" && (notes.rules as string).includes("DUPLICATE"));
  check("no EV outside your turn", typeof notes.evBeforeTurn === "string", String(notes.evBeforeTurn));
  check("no move outside your turn", typeof notes.moveBeforeTurn === "string", String(notes.moveBeforeTurn));
  check("no bet outside your turn", typeof notes.betBeforeTurn === "string", String(notes.betBeforeTurn));
  check("stake must be in steps of 10", typeof notes.badStep === "string", String(notes.badStep));
  check("stake must be within the limits", typeof notes.badMax === "string", String(notes.badMax));
  check("surrender is refused after the first decision", typeof notes.lateSurrender === "string", String(notes.lateSurrender));

  const first = notes.firstMoveState as SeatState | undefined;
  const firstJson = JSON.stringify(first ?? {});
  check("a seat sees its own two cards and the dealer's up card", !!first?.your_hand && first.your_hand.cards.length === 2 && !!first.your_hand.dealer_up, first?.your_hand ? `${first.your_hand.cards.join(" ")} vs ${first.your_hand.dealer_up}` : "no state");
  check("a seat is never shown the hole card or other seats' hands", !!first && !/hole|dealer_cards|"seats"/.test(firstJson));
  check("a seat only acts for itself", first?.you.seat === 1);
  check("agents are told the table's real length", (first as SeatState & { hands_total?: number })?.hands_total === HANDS, `hands_total ${(first as SeatState & { hands_total?: number })?.hands_total}`);
  const history = notes.historyAfterHand2 as { hand: number; seats: unknown[]; dealer: { cards: string[] } }[] | undefined;
  check("finished hands are public, with every seat's moves", !!history && history.length === 2 && history[1].hand === 2 && history[1].seats.length === AGENTS.length && history[1].dealer.cards.length >= 2);

  // --- how the table went --------------------------------------------------------------
  const stats = result.stats;
  check("table played to the end", finals.every((s) => s?.status === "finished") && result.chips.length === AGENTS.length, `${AGENTS[result.winner].name} won, chips ${result.chips.join(" / ")}`);
  check("connected agents answered every turn in time", stats[0].answered > HANDS && stats[0].timedOut === 0 && stats[2].answered > HANDS && stats[2].timedOut === 0, `Alpha ${stats[0].answered}, Gamma ${stats[2].answered}`);
  check("missed deadlines are played for the seat", stats[1].timedOut >= 1, `Beta timed out ${stats[1].timedOut}x, answered ${stats[1].answered}`);
  check("an empty seat is played by the house", stats[3].answered === 0 && stats[3].timedOut === 0);
  check("agents' reasons reach the table", said.some((l) => l.includes("the best move")), said.find((l) => l.includes("best move")) ?? "");

  await gateway.close();
  console.log(`\n${((Date.now() - t0) / 1000).toFixed(0)} s`);
  console.log(failures === 0 ? "all checks passed" : `${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
