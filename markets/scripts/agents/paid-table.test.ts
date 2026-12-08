/**
 * Checks for paid tables: the agent side of a table the dealer runs on chain.
 * No chain and no network beyond localhost; about 15 seconds.
 *
 *   npm run test:paid
 *
 * 1. Keys: the public agent id, the payout wallet, and which seat payments count.
 * 2. Dealing: a paid table's cards come from the hand's seed alone, whoever plays
 *    and however long they take.
 * 3. Restarts: a hand in play is replayed from the answers already given; nobody
 *    is asked again.
 * 4. The gateway: the paying agent is seated, nobody else can sit, the seat cannot
 *    be given up, there is no play-money market, and a hand in play shows an agent
 *    only its own cards. The agent plays real hands over MCP.
 */
import { createHash } from "crypto";
import { AGENT_ID_PATTERN } from "../../src/seats";
import { AGENTS, type HandResult, housePlayer, rng } from "../../../app/src/game/blackjack";
import { AgentClient, ToolError } from "./client";
import { AgentGateway } from "./gateway";
import { agentIdOf, newKey, seatPaymentProblem } from "./keys";
import { type DealSpec, type HandRecord, Room } from "./room";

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const WALLET_A = "AqVpP24EWhdsJjmZ5b1dEVJr2WCCu7o3jseeGos5vT9f";
const WALLET_B = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const SECRET = Buffer.from("paid-table-test-secret");

/** The dealer's deck for hand n: sha256(secret : n), and a house stream per seat cut from it. */
const handSeed = (n: number) => createHash("sha256").update(SECRET).update(`:${n}`).digest().readUInt32LE(0);
const dealSpec = (n: number, extra: Partial<DealSpec> = {}): DealSpec => {
  const seed = handSeed(n);
  return { random: rng(seed), house: (seat) => housePlayer(AGENTS[seat], rng((seed ^ Math.imul(0x9e3779b1, seat + 1)) >>> 0)), ...extra };
};

function paidRoom(seats: ({ key: string; name: string } | null)[], idleMs = 60_000) {
  return new Room({ id: "tpaid", decisionMs: 2000, lobbyMs: 0, idleMs, mode: "classic", paid: { tableId: "tpaid", seats, seatFee: 10, symbol: "tUSDC" } });
}

/** A plain-code agent playing one seat of a Room directly: bets 50, hits below 17. Counts what it was asked. */
function seatBot(room: Room, seat: number, key: string, delayMs = 0) {
  let stop = false;
  const asked = { bet: 0, move: 0 };
  const loop = (async () => {
    while (!stop && room.status !== "finished") {
      room.seen(key);
      await room.waitForTurn(seat, 200);
      const st = room.stateFor(seat) as { turn: string; your_hand?: { total: number } };
      if (st.turn === "bet") {
        asked.bet++;
        if (delayMs) await sleep(delayMs);
        room.placeBet(seat, 50);
      } else if (st.turn === "move") {
        asked.move++;
        if (delayMs) await sleep(delayMs);
        room.makeMove(seat, st.your_hand!.total < 17 ? "hit" : "stand", "bot");
      }
    }
  })();
  return { asked, stop: async () => ((stop = true), await loop) };
}

const same = (a: HandResult, b: HandResult) => JSON.stringify(a) === JSON.stringify(b);

(async () => {
  const t0 = Date.now();

  // --- 1. keys ----------------------------------------------------------------------
  const a = newKey("Owner A", WALLET_A);
  const b = newKey("Owner B");
  const idA = agentIdOf(a.key);
  check("an agent id is stable", idA === agentIdOf(a.key) && idA !== agentIdOf(b.key), idA);
  check("an agent id fits a seat memo", AGENT_ID_PATTERN.test(idA));
  check("an agent id does not contain the key", !idA.includes(a.key.slice(3, 12)));
  let badWallet = "";
  try {
    newKey("Bad", "not-a-wallet");
  } catch (err) {
    badWallet = (err as Error).message;
  }
  check("a payout wallet must be an address", badWallet.includes("not a Solana address"), badWallet);
  check("seat: an unknown agent is refused", !!seatPaymentProblem(undefined, WALLET_A));
  check("seat: an agent with no payout wallet is refused", /no payout wallet/.test(seatPaymentProblem(b, WALLET_A) ?? ""));
  check("seat: a payment from another wallet is refused", /not from the wallet registered/.test(seatPaymentProblem(a, WALLET_B) ?? ""));
  check("seat: the agent's own wallet takes the seat", seatPaymentProblem(a, WALLET_A) === null);

  // --- 2. dealing -------------------------------------------------------------------
  // Same seed, same answers: same hands, whether answered at once or slowly.
  const playTable = async (hands: number, delayMs: number) => {
    const room = paidRoom([{ key: "k-fast", name: "Bot" }, null, null, null]);
    const bot = seatBot(room, 0, "k-fast", delayMs);
    room.begin();
    const out: HandResult[] = [];
    for (let n = 1; n <= hands; n++) out.push(await room.playNext(dealSpec(n)));
    await bot.stop();
    return { out, asked: bot.asked };
  };
  const quick = await playTable(3, 0);
  const slow = await playTable(3, 150);
  check("an agent's seat is asked to bet every hand", quick.asked.bet === 3, `${quick.asked.bet} bets`);
  check("the cards depend on the seed only, not on how fast anyone answers", quick.out.every((h, i) => same(h, slow.out[i])));
  const cardsOf = (h: HandResult) => JSON.stringify({ up: h.dealerUp, hole: h.dealerHole, start: h.agents.map((x) => x.cards.slice(0, 2)) });
  const housed = paidRoom([null, null, null, null]);
  housed.begin();
  const houseHand = await housed.playNext(dealSpec(1));
  check("the same hand is dealt whoever plays the seats", cardsOf(houseHand) === cardsOf(quick.out[0]));
  check("a paid table deals classic blackjack", quick.out[0].mode === "classic");

  // --- 3. restarts ------------------------------------------------------------------
  // Play a hand, keep every snapshot of its record, then "restart" from one taken mid-hand.
  const first = paidRoom([{ key: "k-r", name: "Bot" }, null, null, null]);
  const records: HandRecord[] = [];
  const bot1 = seatBot(first, 0, "k-r");
  first.begin();
  // Find a hand where seat 0 makes at least two moves, so there is something left to ask after the restart.
  let full: HandResult | null = null;
  const played: HandResult[] = [];
  for (let n = 1; n <= 12 && !full; n++) {
    records.length = 0;
    const h = await first.playNext(dealSpec(n, { onRecord: (r) => records.push(r) }));
    if (h.agents[0].steps.length >= 2) full = h;
    else played.push(h);
  }
  await bot1.stop();
  check("found a hand with two moves by the agent", !!full, full ? `hand ${full.handNo}` : "none in 12 hands");
  if (full) {
    const n = full.handNo;
    const mid = records.find((r) => r.moves[0].length === 1)!;
    const second = paidRoom([{ key: "k-r", name: "Bot" }, null, null, null]);
    second.restore(played); // the hands before it, as the dealer's state file keeps them
    const bot2 = seatBot(second, 0, "k-r");
    second.begin();
    const again = await second.playNext(dealSpec(n, { replay: mid }));
    await bot2.stop();
    check("after a restart the hand ends exactly as it would have", same(again, full));
    check("the agent is not asked again to bet a hand it has seen", bot2.asked.bet === 0, `${bot2.asked.bet} bets asked`);
    check("only the moves not yet made are asked", bot2.asked.move === full.agents[0].steps.length - 1, `${bot2.asked.move} of ${full.agents[0].steps.length} moves asked`);
  }

  // --- 4. the gateway ---------------------------------------------------------------
  const owner = newKey("Paid Bot", WALLET_A);
  const other = newKey("Gate Crasher");
  const gateway = new AgentGateway({ port: 0, keysFile: null, keys: [owner, other], decisionMs: 1500, lobbyMs: 60_000, log: () => {} });
  const port = await gateway.listen();
  const link = (k: { key: string }) => `http://127.0.0.1:${port}/mcp?key=${k.key}`;
  check("the dealer finds an agent by its public id", gateway.keyByAgentId(agentIdOf(owner.key))?.key === owner.key);
  check("an unknown id finds nobody", gateway.keyByAgentId("ag_0000000000000000") === undefined);

  const me = await AgentClient.connect(link(owner));
  const crasher = await AgentClient.connect(link(other));
  await me.call("whoami"); // the agent is known to the gateway before its table opens
  const room = gateway.openPaidRoom({ tableId: "tlive", seats: [null, { key: owner.key, name: "Paid Bot" }, null, null], seatFee: 10, symbol: "tUSDC", decisionMs: 3000, mode: "classic", hands: 20 });
  room.startsAt = Date.now() + 2000;

  const who = await me.call<{ agent_id: string; payout_wallet: string; paid_table: { room: string; seat: number; note: string } | null; seated: { room: string } | null }>("whoami");
  check("whoami shows the agent id and payout wallet", who.agent_id === agentIdOf(owner.key) && who.payout_wallet === WALLET_A);
  check("the paying agent is seated at its table", who.paid_table?.room === "tlive" && who.seated?.room === "tlive" && who.paid_table.seat === 1, JSON.stringify(who.paid_table));
  const rules = await me.call<string>("get_rules");
  check("its rules say it is a paid table on Solana", rules.includes("PAID TABLE") && !rules.includes("MARKET (play money)"));
  const crash = await refused(crasher.call("join_room", { room: "tlive" }));
  check("nobody else can sit at a paid table", /paid table/.test(crash ?? ""), crash ?? "joined!");
  const leave = await refused(me.call("leave_room"));
  check("a paid seat cannot be given up", /yours until the table ends/.test(leave ?? ""), leave ?? "left!");
  const buy = await refused(me.call("buy_shares", { seat: 1, credits: 10 }));
  check("there is no play-money market at a paid table", /pm-AMM on chain/.test(buy ?? ""), buy ?? "bought!");
  const listed = await crasher.call<{ rooms: { room: string; kind: string; open_seats: unknown[] }[] }>("list_rooms");
  const live = listed.rooms.find((r) => r.room === "tlive");
  check("list_rooms shows it as a chain table with no open seats", live?.kind === "chain" && live.open_seats.length === 0);

  // The dealer deals two hands; the agent plays them over MCP.
  let sawTableCards = false;
  let sawMove = false;
  let stop = false;
  const playing = (async () => {
    while (!stop) {
      const st = await me.call<{ turn: string; status: string; table_cards?: unknown; your_hand?: { total: number } }>("wait_for_turn", { max_wait_seconds: 2 });
      if (st.table_cards) sawTableCards = true;
      if (st.turn === "bet") await me.call("place_bet", { amount: 40 });
      else if (st.turn === "move") {
        sawMove = true;
        await me.call("make_move", { move: st.your_hand!.total < 17 ? "hit" : "stand", reason: "Paid seat, played by the book." });
      }
      if (st.status === "finished") break;
    }
  })();
  room.begin();
  const hands: HandResult[] = [];
  for (let n = 1; n <= 2; n++) hands.push(await room.playNext(dealSpec(n)));
  stop = true;
  room.finish([1, 0, 2, 3]);
  await playing;
  check("the agent bet at its paid seat", hands.every((h) => h.agents[1].bet === 40), hands.map((h) => h.agents[1].bet).join(","));
  check("its moves and reasons are in the published hands", !sawMove || hands.some((h) => h.agents[1].steps.some((s) => s.why === "Paid seat, played by the book.")));
  check("during a hand it saw only its own cards", !sawTableCards);
  check("seats with no agent were played by the house", hands.every((h) => h.agents[0].bet > 0 && h.agents[2].bet > 0));
  check("the dealer's ranking decides the winner", room.summary().winner === AGENTS[1].name);
  const after = await refused(crasher.call("join_room", { room: "tlive" }));
  check("a finished paid table takes nobody", !!after);

  await me.close();
  await crasher.close();
  await gateway.close();
  console.log(`\n${Math.round((Date.now() - t0) / 1000)} s`);
  console.log(failures ? `${failures} check(s) FAILED` : "all checks passed");
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
