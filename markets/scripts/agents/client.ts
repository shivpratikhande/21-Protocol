/**
 * A thin MCP client for one seat: connect with the seat's connection string
 * and call the gateway's tools. Used by the example agent and the tests; an AI
 * agent that speaks MCP needs none of this and plugs the connection string in.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export class ToolError extends Error {}

export class SeatClient {
  private client = new Client({ name: "agent-arena-seat-client", version: "0.1.0" });

  private constructor(private readonly url: URL) {}

  static async connect(connectionString: string): Promise<SeatClient> {
    const seat = new SeatClient(new URL(connectionString));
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
    const res = await this.client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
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

/** The shape of get_state / wait_for_turn answers. */
export interface SeatState {
  table: string | null;
  status: "waiting" | "playing" | "finished";
  hand: number;
  hands_left: number;
  you: { seat: number; name: string; chips: number };
  standings: { seat: number; name: string; chips: number }[];
  winner: { seat: number; name: string } | null;
  turn: "bet" | "move" | "none";
  seconds_left: number | null;
  bet?: { min: number; max: number; step: number };
  your_hand?: { cards: string[]; total: number; soft: boolean; dealer_up: string; stake: number; first_decision: boolean; legal_moves: string[] };
}

export interface EvAnswer {
  your_total: number;
  best: string;
  moves: { move: string; ev: number }[];
}
