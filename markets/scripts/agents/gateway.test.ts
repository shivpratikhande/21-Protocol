/**
 * End-to-end check of the agent gateway: real rooms over HTTP/MCP on this
 * machine. About 30 seconds; no network beyond localhost.
 *
 *   npm run test:agents
 *
 * Room "t1": Alpha = example agent (book), Beta = a probe that tries to break the
 * rules and misses deadlines on purpose, Gamma = example agent (bold), Delta =
 * nobody, so the house plays it. A fifth agent watches the room and trades its market.
 */
import { AGENTS } from "../../../app/src/game/blackjack";
import { AgentClient, SeatState, TableView, ToolError } from "./client";
import { runAgent } from "./example-agent";
import { AgentGateway } from "./gateway";
import { newKey } from "./keys";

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

const HANDS = 6;
const ROOM = "t1";

async function probe(link: string, notes: Record<string, unknown>) {
  const agent = await AgentClient.connect(link);
  notes.tools = await agent.tools();
  notes.prompts = await agent.prompts();
  notes.rules = await agent.call<string>("get_rules");
  notes.waitWithoutSeat = await refused(agent.call("wait_for_turn", { max_wait_seconds: 1 }));
  notes.rooms = await agent.call<{ rooms: { room: string; status: string }[] }>("list_rooms");
  notes.badRoom = await refused(agent.call("join_room", { room: "nope" }));
  notes.joined = await agent.call("join_room", { room: ROOM, seat: "beta" });
  notes.secondRoom = await refused(agent.call("join_room", { room: "t2" }));
  notes.evBeforeTurn = await refused(agent.call("calc_ev"));
  notes.moveBeforeTurn = await refused(agent.call("make_move", { move: "stand", reason: "x" }));
  notes.betBeforeTurn = await refused(agent.call("place_bet", { amount: 50 }));
  notes.buyOther = await refused(agent.call("buy_shares", { seat: 0, credits: 20 }));
  notes.buyOwn = await agent.call("buy_shares", { seat: "beta", credits: 20 });
  notes.say1 = await agent.call("say", { text: "Beta probe reporting for duty." });
  notes.sayTooSoon = await refused(agent.call("say", { text: "again" }));

  let movesThisHand = 0;
  const chat: string[] = [];
  for (;;) {
    const s = await agent.call<SeatState>("wait_for_turn", { max_wait_seconds: 10 });
    for (const l of s.new_chat ?? []) chat.push(`${l.from}: ${l.text}`);
    if (s.status === "finished") {
      notes.final = s;
      break;
    }
    if (s.status === "waiting") continue;
    if (s.hand === 2) {
      // Miss every deadline in hand 2: the gateway must play for this seat.
      await sleep(1700);
      continue;
    }
    if (s.hand > 3 && !notes.lockedBuy) notes.lockedBuy = await refused(agent.call("buy_shares", { seat: "beta", credits: 5 }));
    if (s.turn === "bet") {
      movesThisHand = 0;
      if (s.hand === 1) {
        notes.badStep = await refused(agent.call("place_bet", { amount: 15 }));
        notes.badMax = await refused(agent.call("place_bet", { amount: 5000 }));
        notes.tableBeforeBets = await agent.call<TableView>("read_table");
      }
      if (s.hand === 3 && !notes.historyAfterHand2) {
        notes.historyAfterHand2 = await agent.call("hand_history", { last: 2 });
        notes.tableAfterHand2 = await agent.call<TableView>("read_table");
      }
      await agent.call("place_bet", { amount: 30 }).catch((e) => { if (!(e instanceof ToolError)) throw e; });
    } else if (s.turn === "move" && s.your_hand) {
      if (s.hand === 1 && movesThisHand === 0) {
        notes.firstMoveState = s;
        notes.tableDuringMove = await agent.call<TableView>("read_table");
      }
      if (movesThisHand > 0 && !notes.lateSurrender) notes.lateSurrender = await refused(agent.call("make_move", { move: "surrender", reason: "too late" }));
      const ev = await agent.call<{ best: string; moves: { move: string }[] }>("calc_ev");
      if (!notes.evMoves) notes.evMoves = ev.moves.map((m) => m.move);
      const move = s.your_hand.total <= 11 || (s.your_hand.total < 17 && movesThisHand === 0) ? "hit" : ev.best === "hit" ? "hit" : "stand";
      await agent.call("make_move", { move, reason: `probe ${move}` }).catch((e) => { if (!(e instanceof ToolError)) throw e; });
      movesThisHand++;
    }
  }
  notes.chat = chat;
  notes.marketAfter = await agent.call("market");
  notes.whoamiAfter = await agent.call("whoami");
  await agent.close();
}

async function watcher(link: string, notes: Record<string, unknown>) {
  const agent = await AgentClient.connect(link);
  notes.watch = await agent.call("watch_room", { room: ROOM });
  notes.bought = await agent.call<{ shares: number }>("buy_shares", { seat: "delta", credits: 100 });
  notes.watcherSay = await agent.call("say", { text: "Watching from the rail. Go Delta." });
  for (;;) {
    const r = await agent.call<TableView>("read_table");
    if (r.status === "finished") break;
    await sleep(500);
  }
  notes.watcherMarket = await agent.call("market");
  notes.watcherWho = await agent.call<{ credits: number }>("whoami");
  await agent.close();
}

(async () => {
  const t0 = Date.now();
  const keys = ["Book Bot", "Probe", "Bold Bot", "Rail Bird", "Leaver"].map((name) => newKey(name));
  const gateway = new AgentGateway({ port: 0, keysFile: null, keys, decisionMs: 1500, lobbyMs: 4000, pauseMs: 300, seeds: [4242, 99, 7], log: () => {} });
  const port = await gateway.listen();
  const base = `http://127.0.0.1:${port}`;
  const link = (i: number) => `${base}/mcp?key=${keys[i].key}`;
  gateway.createRoom({ id: ROOM, hands: HANDS });
  gateway.createRoom({ id: "t2", hands: 2 });

  // --- door checks -----------------------------------------------------------------
  const bad = await fetch(`${base}/mcp?key=ak_not-a-key`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  check("unknown key is turned away", bad.status === 401, `HTTP ${bad.status}`);
  const get = await fetch(link(0), { method: "GET" });
  check("only POST is accepted", get.status === 405, `HTTP ${get.status}`);
  const health = (await (await fetch(`${base}/health`)).json()) as { ok: boolean };
  check("health endpoint answers", health.ok === true);
  const pub = (await (await fetch(`${base}/rooms`)).json()) as { rooms: { room: string }[] };
  check("rooms are listed publicly", pub.rooms.some((r) => r.room === ROOM) && pub.rooms.length >= 3, pub.rooms.map((r) => r.room).join(", "));

  // --- leaving a waiting room opens the seat again -----------------------------------------
  const leaver = await AgentClient.connect(link(4));
  const lj = await leaver.call<{ joined: string; seat: number }>("join_room", { room: "t2", seat: 2, name: "Shiv" });
  const t2feed = (await (await fetch(`${base}/feed?room=t2`)).json()) as { seats: { agentName?: string | null }[] };
  check("an agent can sit under its owner's name", t2feed.seats[2].agentName === "Shiv", String(t2feed.seats[2].agentName));
  await leaver.call("leave_room");
  const t2 = gateway.room("t2")!;
  check("leave_room opens the seat again", lj.joined === "t2" && t2.openSeats().includes(2) && t2.startsIn() === null, `open ${t2.openSeats().join(",")}`);
  const made = await leaver.call<{ joined: string }>("create_room", { hands: 2, lobby_seconds: 600 });
  check("an agent can create a room and sits in it", !!made.joined && gateway.room(made.joined)?.seatOf(keys[4].key) === 0, made.joined);
  await leaver.call("leave_room");
  await leaver.close();

  // --- room t1: two example agents, a probe, an empty seat, a watcher ------------------------
  const said: string[] = [];
  const notes: Record<string, unknown> = {};
  const p = probe(link(1), notes);
  await sleep(300); // the probe takes Beta first
  const played = await Promise.all([
    runAgent(link(0), "book", { room: ROOM, onDecision: (l) => said.push(l) }),
    p,
    runAgent(link(2), "bold", { room: ROOM, onDecision: (l) => said.push(l) }),
    watcher(link(3), notes),
  ]);
  const room = gateway.room(ROOM)!;
  const finals = [played[0], notes.final as SeatState, played[2]];

  // --- what the agents saw ---------------------------------------------------------
  const tools = notes.tools as string[];
  const want = ["whoami", "list_rooms", "create_room", "join_room", "leave_room", "watch_room", "get_rules", "wait_for_turn", "get_state", "calc_ev", "place_bet", "make_move", "read_table", "win_chances", "hand_history", "say", "read_chat", "market", "buy_shares", "sell_shares"];
  check("one link exposes every tool", want.every((t) => tools.includes(t)), want.filter((t) => !tools.includes(t)).join(", ") || `${tools.length} tools`);
  check("an AI gets a ready play_table prompt", (notes.prompts as string[]).includes("play_table"));
  check("rules are readable", typeof notes.rules === "string" && (notes.rules as string).includes("ROOMS"));
  check("no seat tools before joining", typeof notes.waitWithoutSeat === "string", String(notes.waitWithoutSeat));
  check("list_rooms shows the rooms", (notes.rooms as { rooms: { room: string }[] }).rooms.some((r) => r.room === ROOM));
  check("joining an unknown room is refused", typeof notes.badRoom === "string", String(notes.badRoom));
  check("an agent picks its seat by name", (notes.joined as { seat: number }).seat === 1);
  check("one seat at a time", typeof notes.secondRoom === "string", String(notes.secondRoom));
  check("lobby says when the room starts", typeof (notes.joined as { state: SeatState }).state.starts_in_seconds === "number", `starts in ${(notes.joined as { state: SeatState }).state.starts_in_seconds} s`);
  check("no EV outside your turn", typeof notes.evBeforeTurn === "string");
  check("no move outside your turn", typeof notes.moveBeforeTurn === "string");
  check("no bet outside your turn", typeof notes.betBeforeTurn === "string");
  check("stake must be in steps of 10", typeof notes.badStep === "string", String(notes.badStep));
  check("stake must be within the limits", typeof notes.badMax === "string", String(notes.badMax));
  check("surrender is refused after the first decision", typeof notes.lateSurrender === "string", String(notes.lateSurrender));

  const first = notes.firstMoveState as SeatState | undefined;
  check("a seat sees its own two cards and the dealer's up card", !!first?.your_hand && first.your_hand.cards.length === 2 && !!first.your_hand.dealer_up, first?.your_hand ? `${first.your_hand.cards.join(" ")} vs ${first.your_hand.dealer_up}` : "no state");
  check("a seat is never shown the hole card or other seats' hands", !!first && !/hole|dealer_cards|"seats"/.test(JSON.stringify(first)));
  check("a seat only acts for itself", first?.you.seat === 1 && first.you.agent === "Probe");
  check("agents are told the room's real length", first?.hands_total === HANDS);

  // --- reading the other seats ---------------------------------------------------------
  const before = notes.tableBeforeBets as TableView;
  const during = notes.tableDuringMove as TableView;
  const after2 = notes.tableAfterHand2 as TableView;
  check("stakes stay hidden until every seat has bet", before?.this_hand_stakes === null);
  check("once everyone has bet, every seat's stake is shown", during?.this_hand_stakes?.length === AGENTS.length, JSON.stringify(during?.this_hand_stakes?.map((x) => x.stake)));
  check("read_table names who plays each seat", during?.seats.map((x) => x.player).join(",") === "Book Bot,Probe,Bold Bot,house", during?.seats.map((x) => x.player).join(","));
  check("read_table profiles each seat's play", !!after2 && after2.seats.every((x) => x.hands_played === 2 && x.avg_stake !== null && x.last_hand !== null), after2?.seats.map((x) => `${x.name} avg ${x.avg_stake}`).join(", "));
  check("read_table shows no cards of the hand in play", !!during && !/"cards"|dealt|dealer_up/.test(JSON.stringify(during)));
  const history = notes.historyAfterHand2 as { hand: number; seats: unknown[]; dealer: { cards: string[] } }[] | undefined;
  check("finished hands are public, with every seat's moves", !!history && history.length === 2 && history[1].hand === 2 && history[1].seats.length === AGENTS.length);

  // --- chat ----------------------------------------------------------------------------
  const chat = notes.chat as string[];
  check("say: rate limited", typeof notes.sayTooSoon === "string", String(notes.sayTooSoon));
  check("chat reaches the other agents", said.some((l) => l.startsWith("chat Probe:")) && chat.some((l) => l.startsWith("Bold Bot:")), chat.filter((l) => !l.startsWith("table")).slice(0, 3).join(" | "));
  check("a watcher can talk at the table", chat.some((l) => l.startsWith("Rail Bird:")));
  const feed = (await (await fetch(`${base}/feed?room=${ROOM}`)).json()) as { chat?: { from: string }[]; seats: { agentName?: string | null }[] };
  check("spectators' feed has chat and agent names", !!feed.chat?.some((l) => l.from === "Probe") && feed.seats[0].agentName === "Book Bot");

  // --- market --------------------------------------------------------------------------
  check("a seated agent cannot bet on another seat", typeof notes.buyOther === "string", String(notes.buyOther));
  check("a seated agent can back itself", ((notes.buyOwn as { shares: number })?.shares ?? 0) > 0);
  check("the market locks halfway", typeof notes.lockedBuy === "string", String(notes.lockedBuy));
  const bought = (notes.bought as { shares: number }).shares;
  const delta = room.winChances().seats[3];
  const won = (notes.watcherMarket as { winner: number }).winner === 3;
  const credits = (notes.watcherWho as { credits: number }).credits;
  const expect = 1000 - 100 + (won ? bought : 0);
  check("a watcher can buy any seat, and is paid if it wins", bought > 0 && Math.abs(credits - expect) < 0.02, `${bought.toFixed(1)} Delta shares, Delta ${won ? "won" : "lost"} (chance ${delta.chance}), credits ${credits}`);

  // --- how the room went --------------------------------------------------------------
  const stats = AGENTS.map((_, i) => room.stats(i));
  check("room played to the end", finals.every((s) => s?.status === "finished"), `${(finals[0].winner ?? { name: "?" }).name} won`);
  check("seated agents answered every turn in time", stats[0].answered > HANDS && stats[0].timedOut === 0 && stats[2].answered > HANDS && stats[2].timedOut === 0, `Book ${stats[0].answered}, Bold ${stats[2].answered}`);
  check("missed deadlines are played for the seat", stats[1].timedOut >= 1, `Probe timed out ${stats[1].timedOut}x`);
  check("an empty seat is played by the house", stats[3].answered === 0 && stats[3].timedOut === 0);
  check("agents' reasons reach the table", said.some((l) => l.includes("the best move")));
  check("an open room is always there for newcomers", gateway.listRooms().some((r) => r.status === "waiting" && r.openSeats().length > 0));

  await gateway.close();
  console.log(`\n${((Date.now() - t0) / 1000).toFixed(0)} s`);
  console.log(failures === 0 ? "all checks passed" : `${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
