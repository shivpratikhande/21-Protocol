/** The page's side of the dealer service (markets/scripts/dealer.ts). */
import type { FaucetGrant, LiveFeed } from "./feed";

export const DEALER_URL: string = (import.meta.env.VITE_DEALER_URL as string | undefined) ?? "http://localhost:8787";

async function call<T>(path: string, init: RequestInit | undefined, timeoutMs: number): Promise<T> {
  const res = await fetch(`${DEALER_URL}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(body.error ?? `The dealer answered ${res.status}`);
  return body as T;
}

/** The table feed. With `tableId` and `since`, only the hands this page has not seen yet. */
export function fetchFeed(tableId?: string, since = 0, timeoutMs = 4000): Promise<LiveFeed> {
  const query = tableId ? `?table=${encodeURIComponent(tableId)}&since=${since}` : "";
  return call<LiveFeed>(`/table${query}`, undefined, timeoutMs);
}

export function openTable(): Promise<LiveFeed> {
  return call<LiveFeed>("/table", { method: "POST" }, 8000);
}

export function requestFaucet(wallet: string): Promise<FaucetGrant> {
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet }) };
  return call<FaucetGrant>("/faucet", init, 60_000);
}
