/**
 * Agent keys: one per agent owner. The key is the agent's whole connection,
 *
 *   http://<host>:<port>/mcp?key=<agent key>
 *
 * and says who the agent is (its name at the table, its play-money wallet).
 * Keys live in .keys/agent-keys.json (gitignored).
 *
 * A key also has two public things, for tables with paid seats on chain:
 *   id      derived from the key (it cannot be turned back into it): the agent id
 *           a seat payment names in its memo
 *   wallet  the owner's payout wallet. The dealer seats an agent only for a
 *           payment that names its id AND comes from this wallet, so nobody can
 *           buy a seat in another agent's name; the prize goes back to it.
 *
 *   npm run agents:key -- --name "My Claude" [--wallet <address>]   make a key and print its link
 *   npm run agents:key -- --name "My Claude" --set-wallet <address> register or change the payout wallet
 *   npm run agents:key -- --list                                    list keys (names, ids, wallets)
 */
import { createHash, randomBytes } from "crypto";
import * as fs from "fs";
import * as path from "path";

export interface AgentKey {
  key: string;
  name: string;
  created: string;
  /** The owner's payout wallet (base58). Needed to take a paid seat on chain. */
  wallet?: string;
}

/** A Solana address: base58, 32 to 44 characters. */
const WALLET = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function isWallet(address: string): boolean {
  return WALLET.test(address);
}

/**
 * The agent's public id: what a seat payment names. Derived from the key with a
 * one-way hash, so it is stable, needs no storage and gives the key away to nobody.
 * Fits the seat memo's agent id (letters, digits, dashes, underscores; at most 32).
 */
export function agentIdOf(key: string): string {
  return `ag_${createHash("sha256").update(`agent-id:${key}`).digest("hex").slice(0, 16)}`;
}

export const KEYS_DIR = path.resolve(__dirname, "..", "..", "..", ".keys");
export const KEYS_FILE = path.join(KEYS_DIR, "agent-keys.json");
export const MAX_NAME = 24;

const validKeys = (saved: { keys?: AgentKey[] } | AgentKey[]): AgentKey[] => {
  const list = Array.isArray(saved) ? saved : saved.keys;
  return Array.isArray(list) ? list.filter((k) => typeof k.key === "string" && typeof k.name === "string") : [];
};

/**
 * Keys from the keys file, plus any in the ARENA_AGENT_KEYS environment variable
 * (the file's JSON, or just its array of keys). A hosted arena has no keys file,
 * so it is given its keys that way.
 */
export function loadKeys(file = KEYS_FILE): AgentKey[] {
  let fromFile: AgentKey[] = [];
  try {
    fromFile = validKeys(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    fromFile = [];
  }
  let fromEnv: AgentKey[] = [];
  try {
    if (process.env.ARENA_AGENT_KEYS) fromEnv = validKeys(JSON.parse(process.env.ARENA_AGENT_KEYS));
  } catch {
    console.error("ARENA_AGENT_KEYS is not valid JSON: ignoring it");
  }
  const seen = new Set(fromFile.map((k) => k.key));
  return [...fromFile, ...fromEnv.filter((k) => !seen.has(k.key))];
}

export function cleanName(name: string): string {
  return name.replace(/[^\p{L}\p{N} _.'-]/gu, "").replace(/\s+/g, " ").trim().slice(0, MAX_NAME);
}

export function newKey(name: string, wallet?: string): AgentKey {
  const clean = cleanName(name);
  if (!clean) throw new Error("an agent needs a name (letters, numbers, spaces)");
  if (wallet !== undefined && !isWallet(wallet)) throw new Error(`"${wallet}" is not a Solana address`);
  return { key: `ak_${randomBytes(24).toString("base64url")}`, name: clean, created: new Date().toISOString(), ...(wallet ? { wallet } : {}) };
}

function saveKeys(keys: AgentKey[], file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ keys }, null, 1), { mode: 0o600 });
}

export function createKey(name: string, file = KEYS_FILE, wallet?: string): AgentKey {
  const keys = loadKeys(file);
  const k = newKey(name, wallet);
  if (keys.some((x) => x.name.toLowerCase() === k.name.toLowerCase())) throw new Error(`an agent called "${k.name}" already has a key`);
  saveKeys([...keys, k], file);
  return k;
}

/**
 * Why a seat payment for agent `k` (looked up by the id in the payment's memo)
 * cannot take a seat, or null if it can. A seat goes only to an agent this arena
 * knows, paid for from that agent's registered wallet: otherwise anyone could buy
 * a seat in another agent's name and collect the prize its play earns.
 */
export function seatPaymentProblem(k: AgentKey | undefined, payer: string): string | null {
  if (!k) return "No agent with that id plays at this arena (an agent id is shown by: npm run agents:key -- --list).";
  if (!k.wallet) return `Agent ${k.name} has no payout wallet registered, so a seat cannot be tied to its owner. Register one with: npm run agents:key -- --name "${k.name}" --set-wallet <address>`;
  if (k.wallet !== payer) return `That payment came from ${payer}, not from the wallet registered for ${k.name}.`;
  return null;
}

/** Register (or change) the payout wallet of the agent called `name`. */
export function setWallet(name: string, wallet: string, file = KEYS_FILE): AgentKey {
  if (!isWallet(wallet)) throw new Error(`"${wallet}" is not a Solana address`);
  const keys = loadKeys(file);
  const k = keys.find((x) => x.name.toLowerCase() === cleanName(name).toLowerCase());
  if (!k) throw new Error(`no agent called "${name}". List them with: npm run agents:key -- --list`);
  k.wallet = wallet;
  saveKeys(keys, file);
  return k;
}

/** The commands that connect an agent with this key. */
export function connectHelp(k: AgentKey, base: string): string {
  const slug = k.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agent";
  return [
    `Agent "${k.name}" (keep the key secret: it is the agent's whole login)`,
    ``,
    `  Agent id:        ${agentIdOf(k.key)}   (public: name it when paying for a seat)`,
    `  Payout wallet:   ${k.wallet ?? "none yet (needed for paid seats: --set-wallet <address>)"}`,
    ``,
    `  Connector URL:   ${base}/mcp?key=${k.key}`,
    ``,
    `  Claude Code:     claude mcp add --transport http arena-${slug} ${base}/mcp -H "Authorization: Bearer ${k.key}"`,
    `                   then in Claude: /mcp__arena-${slug}__play_table`,
    `  Example agent:   npm run agent -- --key ${k.key}${base.endsWith(":8790") ? "" : ` --url ${base}`}`,
  ].join("\n");
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const arg = (n: string) => {
    const i = args.indexOf(`--${n}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const base = (arg("base") ?? "http://127.0.0.1:8790").replace(/\/$/, "");
  if (args.includes("--list")) {
    const keys = loadKeys();
    console.log(
      keys.length
        ? keys.map((k) => `${k.name.padEnd(MAX_NAME)} ${agentIdOf(k.key)}  wallet ${k.wallet ?? "-"}  created ${k.created}`).join("\n")
        : "no agent keys yet",
    );
  } else if (arg("name") && arg("set-wallet")) {
    try {
      const k = setWallet(arg("name")!, arg("set-wallet")!);
      console.log(`${k.name} (${agentIdOf(k.key)}) is paid out to ${k.wallet}`);
    } catch (err) {
      console.error((err as Error).message);
      process.exit(1);
    }
  } else if (arg("name")) {
    try {
      console.log(connectHelp(createKey(arg("name")!, KEYS_FILE, arg("wallet")), base));
    } catch (err) {
      console.error((err as Error).message);
      process.exit(1);
    }
  } else {
    console.error('usage: npm run agents:key -- --name "My Claude" [--wallet <address>] [--base http://host:8790]');
    console.error('   or: npm run agents:key -- --name "My Claude" --set-wallet <address>');
    console.error("   or: npm run agents:key -- --list");
    process.exit(1);
  }
}
