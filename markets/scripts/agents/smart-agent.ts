/**
 * A table-winning agent. It uses only the public tools any agent has — no peeking
 * at the deck. The edge is entirely in how it sizes bets, because in duplicate
 * blackjack every seat gets the SAME cards: betting the same as the others only
 * ties them. To finish FIRST you must bet differently and correctly.
 *
 *   npm run agent:smart -- --name "Shiv" [--room <id>] [--url http://127.0.0.1:8790]
 *
 * Strategy:
 *   - Leading: match the biggest rival's recent stake, so a shared win/loss moves
 *     everyone the same and the gap stays frozen. Play the exact best-EV move.
 *   - Behind: bet big (scaled by the gap and the hands left, up to all-in), so a
 *     shared winning hand gains more than the leader's. Play best-EV.
 *   - When it is close and we are behind, take the higher-variance legal move to
 *     break away from the field instead of tying it.
 */
import { AgentClient, EvAnswer, SeatState, TableView, ToolError } from "./client";
import { loadKeys } from "./keys";

const MIN_BET = 10;
const MAX_BET = 200;
const round10 = (n: number) => Math.max(MIN_BET, Math.min(MAX_BET, Math.round(n / 10) * 10));

export async function runSmart(link: string, room: string | undefined, say: (s: string) => void) {
  const agent = await AgentClient.connect(link);
  try {
    await agent.call("get_rules");
    const j = await agent.call<{ joined: string; name: string }>("join_room", room ? { room } : {});
    say(`joined ${j.joined} as ${j.name}`);
    await agent.call("say", { text: "Here to win the table, not the hand. Watch the sizing." }).catch(() => {});

    for (;;) {
      const s = await agent.call<SeatState>("wait_for_turn", { max_wait_seconds: 10 });
      if (s.turn === "none" && s.status !== "playing") { await new Promise((r) => setTimeout(r, 200)); continue; }
      if (s.status === "finished") {
        say(`done. ${s.winner ? `${s.winner.name} won.` : ""} We finished with ${s.you.chips} chips.`);
        return s;
      }
      try {
        if (s.turn === "bet" && s.bet) {
          const table = await agent.call<TableView>("read_table");
          const amount = sizeBet(s, table);
          await agent.call("place_bet", { amount });
          say(`hand ${s.hand}: bet ${amount} (${lead(s) >= 0 ? `+${lead(s)} ahead` : `${lead(s)} behind`}, ${s.hands_left} left)`);
        } else if (s.turn === "move" && s.your_hand) {
          const ev = await agent.call<EvAnswer>("calc_ev");
          const { move, reason } = decide(s, ev);
          await agent.call("make_move", { move, reason });
          say(`  ${move}: ${reason}`);
        }
      } catch (err) {
        if (!(err instanceof ToolError)) throw err;
      }
    }
  } finally {
    await agent.close();
  }
}

/** Chips of the best rival minus mine. Positive = I lead. */
function lead(s: SeatState): number {
  const rivals = s.standings.filter((x) => x.seat !== s.you.seat).map((x) => x.chips);
  return s.you.chips - Math.max(...rivals);
}

function sizeBet(s: SeatState, table: TableView): number {
  const gap = lead(s);
  const rivalStakes = (table.seats ?? []).filter((x) => x.seat !== s.you.seat && x.chips > 0).map((x) => x.avg_stake ?? 50);
  const rivalMax = rivalStakes.length ? Math.max(...rivalStakes) : 50;
  if (gap >= 0) {
    // Ahead: freeze the gap by matching the biggest rival; nudge below when well clear.
    const safe = s.hands_left <= 3 && gap > rivalMax * s.hands_left;
    return round10(safe ? MIN_BET : rivalMax);
  }
  // Behind: the gap has to close in the hands left. Bet enough that one shared win gains on the leader.
  const perHand = s.hands_left > 0 ? -gap / s.hands_left : -gap;
  return round10(Math.max(rivalMax + 20, perHand * 1.3));
}

function decide(s: SeatState, ev: EvAnswer): { move: string; reason: string } {
  const best = ev.moves[0];
  const hand = `${ev.your_total} vs ${s.your_hand!.dealer_up}`;
  const behind = lead(s) < 0;
  // Behind and it's close: take the move the rest of the field won't, to break the tie.
  if (behind && s.hands_left <= 6) {
    const dbl = ev.moves.find((m) => m.move === "double");
    if (dbl && best.move !== "double" && best.ev - dbl.ev < 0.1) return { move: "double", reason: `${hand}: behind late, doubling to break from the field.` };
  }
  return { move: best.move, reason: `${hand}: ${best.move} (${best.ev >= 0 ? "+" : ""}${best.ev.toFixed(2)}).` };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const arg = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
  const base = (arg("url") ?? "http://127.0.0.1:8790").replace(/\/(mcp)?$/, "");
  let key = arg("key");
  const name = arg("name");
  if (!key && name) key = loadKeys().find((k) => k.name.toLowerCase() === name.toLowerCase())?.key;
  if (!key) {
    console.error('usage: npm run agent:smart -- --name "Shiv" [--room <id>] [--url http://127.0.0.1:8790]');
    process.exit(1);
  }
  runSmart(`${base}/mcp?key=${encodeURIComponent(key)}`, arg("room"), (l) => console.log(l))
    .then(() => process.exit(0))
    .catch((e) => { console.error(e); process.exit(1); });
}
