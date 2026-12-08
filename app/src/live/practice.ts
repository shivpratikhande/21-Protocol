/**
 * A practice table (markets/scripts/agents/table.ts): agents connected through
 * the agent gateway play the seats, with no chain and no money. The watch page
 * follows it with `?practice` (or `?practice=<gateway url>`) and shows each
 * finished hand, with play-money odds.
 *
 * Types are shared with the gateway, which serves this at GET /feed.
 */
import type { HandResult } from "../game/blackjack";

export interface PracticeFeed {
  tableId: string | null;
  status: "waiting" | "playing" | "finished";
  handsTotal: number;
  /** Finished hands only, oldest first. */
  hands: HandResult[];
  chips: number[];
  winner: number | null;
  /** Who plays each seat: a connected agent, or the house strategy. */
  /** agent: an agent was playing the seat when the table began. connected: an agent is connected right now. */
  seats: { seat: number; name: string; agent: boolean; connected: boolean }[];
}

export const DEFAULT_PRACTICE_URL = "http://127.0.0.1:8790";

export async function fetchPractice(base: string, timeoutMs = 3000): Promise<PracticeFeed> {
  const res = await fetch(`${base.replace(/\/$/, "")}/feed`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`practice table answered ${res.status}`);
  return (await res.json()) as PracticeFeed;
}
