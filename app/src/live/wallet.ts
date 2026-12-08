/**
 * Wallets that can sign for a bettor.
 *
 *   guest      a throwaway devnet keypair kept in this browser, so the table can
 *              be tried without installing anything. Test funds only.
 *   phantom…   a browser-extension wallet, through the provider it injects.
 *
 * Both have the shape Anchor's provider expects: publicKey, signTransaction,
 * signAllTransactions.
 */
import { Keypair, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";

export type WalletKind = "guest" | "phantom" | "solflare" | "backpack";
type AnyTx = Transaction | VersionedTransaction;

export interface ArenaWallet {
  kind: WalletKind;
  label: string;
  publicKey: PublicKey;
  signTransaction<T extends AnyTx>(tx: T): Promise<T>;
  signAllTransactions<T extends AnyTx>(txs: T[]): Promise<T[]>;
  disconnect(): Promise<void>;
}

export const WALLET_LABEL: Record<WalletKind, string> = {
  guest: "Guest",
  phantom: "Phantom",
  solflare: "Solflare",
  backpack: "Backpack",
};

/** The interface extension wallets inject into the page. */
interface Injected {
  publicKey: { toString(): string } | null;
  connect(options?: { onlyIfTrusted?: boolean }): Promise<unknown>;
  disconnect(): Promise<void>;
  signTransaction<T extends AnyTx>(tx: T): Promise<T>;
  signAllTransactions<T extends AnyTx>(txs: T[]): Promise<T[]>;
}

function injected(kind: WalletKind): Injected | null {
  const w = window as unknown as {
    phantom?: { solana?: Injected & { isPhantom?: boolean } };
    solflare?: Injected & { isSolflare?: boolean };
    backpack?: Injected & { isBackpack?: boolean };
  };
  if (kind === "phantom") return w.phantom?.solana?.isPhantom ? w.phantom.solana : null;
  if (kind === "solflare") return w.solflare?.isSolflare ? w.solflare : null;
  if (kind === "backpack") return w.backpack?.isBackpack ? w.backpack : null;
  return null;
}

/** Extension wallets present in this browser. */
export function installedWallets(): WalletKind[] {
  return (["phantom", "solflare", "backpack"] as const).filter((k) => injected(k) !== null);
}

const GUEST_KEY = "agent-arena:guest-wallet:devnet";
const LAST_KEY = "agent-arena:last-wallet";

function guestKeypair(): Keypair {
  try {
    const saved = localStorage.getItem(GUEST_KEY);
    if (saved) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(saved) as number[]));
  } catch {
    // unreadable: start a new one
  }
  const fresh = Keypair.generate();
  localStorage.setItem(GUEST_KEY, JSON.stringify(Array.from(fresh.secretKey)));
  return fresh;
}

function guestWallet(): ArenaWallet {
  const keypair = guestKeypair();
  const sign = <T extends AnyTx>(tx: T): T => {
    if (tx instanceof Transaction) tx.partialSign(keypair);
    else tx.sign([keypair]);
    return tx;
  };
  return {
    kind: "guest",
    label: WALLET_LABEL.guest,
    publicKey: keypair.publicKey,
    signTransaction: async (tx) => sign(tx),
    signAllTransactions: async (txs) => txs.map(sign),
    disconnect: async () => {},
  };
}

/** Connect a wallet. `quiet` reconnects an extension only if the user approved this site before. */
export async function connectWallet(kind: WalletKind, quiet = false): Promise<ArenaWallet> {
  if (kind === "guest") {
    localStorage.setItem(LAST_KEY, kind);
    return guestWallet();
  }
  const provider = injected(kind);
  if (!provider) throw new Error(`${WALLET_LABEL[kind]} is not installed in this browser`);
  await provider.connect(quiet ? { onlyIfTrusted: true } : undefined);
  if (!provider.publicKey) throw new Error(`${WALLET_LABEL[kind]} did not share an address`);
  localStorage.setItem(LAST_KEY, kind);
  return {
    kind,
    label: WALLET_LABEL[kind],
    publicKey: new PublicKey(provider.publicKey.toString()),
    signTransaction: (tx) => provider.signTransaction(tx),
    signAllTransactions: (txs) => provider.signAllTransactions(txs),
    disconnect: () => provider.disconnect(),
  };
}

/** The wallet this browser used last time, reconnected without a prompt when possible. */
export async function reconnectWallet(): Promise<ArenaWallet | null> {
  const last = localStorage.getItem(LAST_KEY) as WalletKind | null;
  if (!last || !(last in WALLET_LABEL)) return null;
  try {
    return await connectWallet(last, true);
  } catch {
    return null;
  }
}

export function forgetWallet(): void {
  localStorage.removeItem(LAST_KEY);
}
