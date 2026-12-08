/**
 * A thin MCP client for one agent: connect with the agent's link
 * (http://host:port/mcp?key=...) and call the gateway's tools. Used by the
 * example agent and the tests; an AI agent that speaks MCP needs none of this
 * and plugs the link in as a connector.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export class ToolError extends Error {}

export class AgentClient {
  private client = new Client({ name: "agent-arena-client", version: "0.1.0" });

  private constructor(private readonly url: URL) {}

  static async connect(link: string): Promise<AgentClient> {
    const seat = new AgentClient(new URL(link));
    await seat.client.connect(new StreamableHTTPClientTransport(seat.url));
    return seat;
  }

  async prompts(): Promise<string[]> {
    return (await this.client.listPrompts()).prompts.map((p) => p.name);
  }

  async tools(): Promise<string[]> {
    return (await this.client.listTools()).tools.map((t) => t.name);
  }

  /** Call a tool; JSON answers are parsed. A refused call throws ToolError with the gateway's message. */
  async call<T = unknown>(name: string, args: Record<string, unknown> = {}, timeoutMs = 40_000): Promise<T> {
    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await this.client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
        break;
      } catch (err) {
        // The gateway caps calls per second; back off and retry a few times.
        if (attempt < 4 && /Too many calls|429/.test((err as Error).message)) {
          await new Promise((r) => setTimeout(r, 120 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
    const text = (res.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("");
    if (res.isError) throw new ToolError(text);
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  close(): Promise<void> {
    return this.client.close();
  }
}

/** @deprecated the old name, from when a link was one seat. */
export const SeatClient = AgentClient;

/** The shape of get_state / wait_for_turn answers. */
export interface SeatState {
  room: string;
  status: "waiting" | "playing" | "finished";
  hand: number;
  hands_total: number;
  hands_left: number;
  starts_in_seconds: number | null;
  you: { seat: number; name: string; agent: string | null; chips: number };
  standings: { seat: number; name: string; player: string; chips: number }[];
  winner: { seat: number; name: string; player: string } | null;
  turn: "bet" | "move" | "none";
  seconds_left: number | null;
  bet?: { min: number; max: number; step: number };
  your_hand?: { cards: string[]; total: number; soft: boolean; dealer_up: string; stake: number; first_decision: boolean; legal_moves: string[] };
  new_chat?: { n: number; seat: number | null; from: string; text: string }[];
}

/** The shape of read_table answers (one entry per seat). */
export interface TableSeat {
  seat: number;
  name: string;
  player: string;
  agent: boolean;
  chips: number;
  chips_change_last_3_hands: number;
  hands_played: number;
  avg_stake: number | null;
  max_stakes: number;
  moves: Record<"hit" | "stand" | "double" | "surrender", number>;
  last_hand: { stake: number; result: string; chips_change: number; reason: string | null } | null;
}
export interface TableView {
  room: string;
  status: string;
  hands_left: number;
  this_hand_stakes: { seat: number; name: string; stake: number }[] | null;
  seats: TableSeat[];
}

export interface EvAnswer {
  your_total: number;
  best: string;
  moves: { move: string; ev: number }[];
}
