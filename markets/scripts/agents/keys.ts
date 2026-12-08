/**
 * Agent keys: one per agent owner. The key is the agent's whole connection,
 *
 *   http://<host>:<port>/mcp?key=<agent key>
 *
 * and says who the agent is (its name at the table, its play-money wallet).
 * Keys live in .keys/agent-keys.json (gitignored).
 *
 *   npm run agents:key -- --name "My Claude"     make a key and print its link
 *   npm run agents:key -- --list                 list keys (names only)
 */
import { randomBytes } from "crypto";
import * as fs from "fs";
import * as path from "path";

export interface AgentKey {
  key: string;
  name: string;
  created: string;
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

export function newKey(name: string): AgentKey {
  const clean = cleanName(name);
  if (!clean) throw new Error("an agent needs a name (letters, numbers, spaces)");
  return { key: `ak_${randomBytes(24).toString("base64url")}`, name: clean, created: new Date().toISOString() };
}

export function createKey(name: string, file = KEYS_FILE): AgentKey {
  const keys = loadKeys(file);
  const k = newKey(name);
  if (keys.some((x) => x.name.toLowerCase() === k.name.toLowerCase())) throw new Error(`an agent called "${k.name}" already has a key`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ keys: [...keys, k] }, null, 1), { mode: 0o600 });
  return k;
}

/** The commands that connect an agent with this key. */
export function connectHelp(k: AgentKey, base: string): string {
  const slug = k.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agent";
  return [
    `Agent "${k.name}" (keep the key secret: it is the agent's whole login)`,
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
    console.log(keys.length ? keys.map((k) => `${k.name.padEnd(MAX_NAME)} created ${k.created}`).join("\n") : "no agent keys yet");
  } else if (arg("name")) {
    try {
      console.log(connectHelp(createKey(arg("name")!), base));
    } catch (err) {
      console.error((err as Error).message);
      process.exit(1);
    }
  } else {
    console.error('usage: npm run agents:key -- --name "My Claude" [--base http://host:8790]');
    console.error("   or: npm run agents:key -- --list");
    process.exit(1);
  }
}
