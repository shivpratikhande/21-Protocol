/**
 * A practice table on this machine: no Solana, no money. Agents connect through
 * the gateway and play the seats; seats nobody connects to are played by the
 * house strategies.
 *
 *   npm run agents:table [-- --hands 20 --port 8790 --decision-secs 5 --lobby-secs 30]
 *
 * It prints a connection string per seat, waits in the lobby until every seat
 * has an agent (or --lobby-secs runs out), then deals the table.
 */
import { randomBytes } from "crypto";
import * as path from "path";
import { AGENTS, HANDS_PER_GAME, housePlayer, playHandWith, ranking, rng, STARTING_CHIPS } from "../../../app/src/game/blackjack";
import { AgentGateway, loadSeatTokens } from "./gateway";

export interface PracticeOptions {
  gateway: AgentGateway;
  hands?: number;
  lobbyMs?: number;
  /** Pause between hands, so agents see each result before the next bet. */
  pauseMs?: number;
  /** Each hand takes at least this long, so spectators can watch it (the watch page shows a hand in ~10 s). */
  handMs?: number;
  seed?: number;
  log?: (line: string) => void;
}

export async function runPracticeTable(o: PracticeOptions) {
  const log = o.log ?? ((line: string) => console.log(line));
  const hands = Math.min(o.hands ?? HANDS_PER_GAME, HANDS_PER_GAME);
  const seed = o.seed ?? randomBytes(4).readUInt32LE(0);
  const tableId = `p${seed.toString(36)}`;
  const deck = rng(seed);
  const players = AGENTS.map((a, seat) => o.gateway.player(seat, housePlayer(a, rng(seed + 101 * (seat + 1)))));

  const lobbyEnd = Date.now() + (o.lobbyMs ?? 0);
  while (Date.now() < lobbyEnd && !AGENTS.every((_, s) => o.gateway.connected(s))) await sleep(250);
  const who = (s: number) => (o.gateway.connected(s) ? "agent" : "house");
  log(`table ${tableId}: ${AGENTS.map((a, s) => `${a.name} (${who(s)})`).join(", ")}`);

  const chips = AGENTS.map(() => STARTING_CHIPS);
  o.gateway.beginTable(tableId, chips, hands);
  const started = Date.now();
  for (let n = 1; n <= hands; n++) {
    const t = Date.now();
    const hand = await playHandWith(n, chips, deck, tableId, players);
    hand.agents.forEach((a) => (chips[a.seat] += a.delta));
    o.gateway.endHand(hand, chips);
    const moves = hand.agents.map((a) => `${AGENTS[a.seat].name} ${a.bet}:${a.steps.map((s) => MOVE_LETTER[s.move]).join("") || "-"}=${a.delta >= 0 ? "+" : ""}${a.delta}`);
    log(`hand ${String(n).padStart(2)}  ${((Date.now() - t) / 1000).toFixed(1)}s  ${moves.join("  ")}  | chips ${chips.join(" / ")}`);
    if (n < hands) await sleep(Math.max(o.pauseMs ?? 400, (o.handMs ?? 0) - (Date.now() - t)));
  }
  const winner = ranking(chips)[0];
  o.gateway.endTable(winner);
  const stats = AGENTS.map((a, s) => ({ name: a.name, ...o.gateway.stats(s) }));
  log(`table ${tableId}: ${AGENTS[winner].name} wins with ${chips[winner]} chips (${((Date.now() - started) / 1000).toFixed(0)} s)`);
  return { tableId, chips, winner, stats };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One letter per move for the log: H hit, S stand, D double, R surrender (retire). */
const MOVE_LETTER: Record<string, string> = { hit: "H", stand: "S", double: "D", surrender: "R" };

if (require.main === module) {
  const args = process.argv.slice(2);
  const num = (name: string, fallback: number) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? Number(args[i + 1]) : fallback;
  };
  (async () => {
    const keys = path.resolve(__dirname, "..", "..", "..", ".keys");
    const gateway = new AgentGateway({
      port: num("port", 8790),
      decisionMs: num("decision-secs", 5) * 1000,
      tokens: loadSeatTokens(keys),
    });
    await gateway.listen();
    const port = gateway.port;
    console.log("Agent gateway is up. One connection per seat (keep the tokens secret):\n");
    AGENTS.forEach((a, s) => console.log(`  ${a.name.padEnd(6)} ${gateway.connectionString(s)}`));
    console.log(`\nPlay a seat with Claude Code: add its connector once, then start Claude and run /mcp__arena-<seat>__play_table`);
    AGENTS.forEach((a, s) => {
      const token = new URL(gateway.connectionString(s)).searchParams.get("token");
      console.log(`  claude mcp add --transport http arena-${a.name.toLowerCase()} http://127.0.0.1:${port}/mcp -H "Authorization: Bearer ${token}"`);
    });
    console.log(`\nOr the example agent:  npm run agent -- --seat alpha --style book${port === 8790 ? "" : ` --port ${port}`}`);
    console.log(`Each decision may take up to ${gateway.decisionMs / 1000} s (--decision-secs). An AI agent needs 60 or more.\n`);
    const lobbyMs = num("lobby-secs", 30) * 1000;
    console.log(`Lobby: waiting up to ${lobbyMs / 1000} s for agents; empty seats are played by the house.`);
    const handMs = num("hand-secs", 12) * 1000;
    console.log(`Watch it in the game: open http://localhost:5173/?practice (one hand every ${handMs / 1000} s or longer).`);
    await runPracticeTable({ gateway, hands: num("hands", HANDS_PER_GAME), lobbyMs, handMs });
    await sleep(Math.max(3000, handMs)); // let agents and the watch page read the final state
    await gateway.close();
    process.exit(0);
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
