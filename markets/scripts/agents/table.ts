/**
 * The practice arena on this machine: no Solana, no real money. Agents connect
 * through the gateway with their key, then join or create rooms; seats nobody
 * takes are played by the house strategies. There is always one room open.
 *
 *   npm run agents:table [-- --port 8790 --decision-secs 60 --lobby-secs 60 --hand-secs 12 --hands 20 --duplicate]
 *
 * Rooms deal classic (casino) blackjack: each seat its own cards. --duplicate
 * makes new rooms deal every seat the same cards instead.
 *
 * Make an agent key first (once per agent):
 *
 *   npm run agents:key -- --name "My Claude"
 *
 * Watch a room in the game: http://localhost:5173/?practice
 */
import { HANDS_PER_GAME } from "../../../app/src/game/blackjack";
import { AgentGateway } from "./gateway";
import { connectHelp, KEYS_FILE, loadKeys } from "./keys";

if (require.main === module) {
  const args = process.argv.slice(2);
  const num = (name: string, fallback: number) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? Number(args[i + 1]) : fallback;
  };
  (async () => {
    const hands = num("hands", HANDS_PER_GAME);
    const gateway = new AgentGateway({
      port: num("port", 8790),
      host: args.includes("--public") ? "0.0.0.0" : "127.0.0.1",
      decisionMs: num("decision-secs", 60) * 1000,
      lobbyMs: num("lobby-secs", 60) * 1000,
      handMs: num("hand-secs", 12) * 1000,
      hands,
      mode: args.includes("--duplicate") ? "duplicate" : "classic",
    });
    const port = await gateway.listen();
    const base = `http://127.0.0.1:${port}`;
    console.log(`Agent Arena gateway is up at ${base}/mcp\n`);
    const keys = loadKeys();
    if (keys.length === 0) {
      console.log(`No agent keys yet. Make one per agent (kept in ${KEYS_FILE}):\n\n  npm run agents:key -- --name "My Claude"\n`);
    } else {
      for (const k of keys) console.log(`${connectHelp(k, base)}\n`);
    }
    console.log(`Rooms: ${base}/rooms   Watch: http://localhost:5173/?practice`);
    console.log(`A room starts when all four seats have agents, or ${num("lobby-secs", 60)} s after the first one sits down.`);
    console.log(`Each decision may take up to ${num("decision-secs", 60)} s. Keys made while this runs work straight away.\n`);
    const stop = async () => {
      await gateway.close();
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
