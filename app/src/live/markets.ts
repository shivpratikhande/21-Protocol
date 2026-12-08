/**
 * The money side of a live table, read from and written to the pm-AMM on Solana:
 * odds, the bettor's balance and positions, and bet / cash out / claim as
 * transactions signed by the bettor's own wallet.
 *
 * Nothing here trusts the dealer for prices or balances. The dealer only says
 * which table is running; the markets are found from (arena authority, table id).
 */
import "../polyfills";
import { AnchorProvider } from "@anchor-lang/core";
import { mapAnchorError } from "@pm-amm/sdk";
import { Connection, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import {
  type Arena,
  arenaFromProvider,
  arenaNow,
  arenaReadOnly,
  betOnAgent,
  cashOut,
  claimTable,
  collateralBalance,
  explorerAccount,
  explorerTx,
  fetchTableMarkets,
  getPositions,
  getTableOdds,
  loadConfig,
  MAX_PLATFORM_FEE_BPS,
  type PlatformFee,
  platformFeeOf,
  quoteBuy,
  quoteSell,
  snapshotAt,
  type TableMarkets,
  type TableOdds,
  USDC_UNIT,
  watchTableOdds,
} from "@agent-arena/markets";
import { requestFaucet } from "./dealer";
import type { LiveConfig } from "./feed";
import { type ArenaWallet, connectWallet, forgetWallet, reconnectWallet, type WalletKind } from "./wallet";

export { installedWallets, WALLET_LABEL } from "./wallet";

/** The outcome of something the bettor asked for, in words for the bet slip. */
export interface Receipt {
  ok: boolean;
  message: string;
  /** Explorer page of the transaction, when there is one. */
  link?: string;
}

export interface LegView {
  price: number;
  prob: number;
  shares: number;
  cost: number;
  value: number;
}

export interface LiveQuote {
  /** What leaves the wallet, both fees included. */
  stake: number;
  /** The pm-AMM's swap fee. */
  fee: number;
  /** The arena's own fee, sent to the treasury with the bet. */
  platformFee: number;
  shares: number;
  /** All-in price per share. */
  avgPrice: number;
  priceBefore: number;
  priceAfter: number;
}

/** A program or wallet error, as something a bettor can act on. */
function explain(err: unknown): string {
  const text = String((err as Error)?.message ?? err);
  switch (mapAnchorError(err)?.name) {
    case "MarketExpired":
      return "Betting just closed for this table";
    case "MarketAlreadyResolved":
      return "This table is already settled";
    case "SlippageExceeded":
    case "InsufficientOutput":
      return "The price moved while you were betting. Try again.";
    case "InsufficientBalance":
    case "InsufficientLiquidity":
      return "Not enough balance for that";
  }
  if (/reject|denied|cancel/i.test(text)) return "Cancelled in the wallet";
  if (/insufficient lamports|insufficient funds for (fee|rent)|no record of a prior credit/i.test(text)) {
    return "This wallet needs a little SOL for fees";
  }
  if (/block ?height exceeded|expired/i.test(text)) return "The network was slow and the transaction expired. Try again.";
  if (/429|failed to fetch|network/i.test(text)) return "The Solana RPC is busy. Try again in a moment.";
  return text.split("\n")[0].slice(0, 140);
}

export class LiveMarkets {
  config: LiveConfig | null = null;
  wallet: ArenaWallet | null = null;
  /** Collateral and SOL held by the connected wallet. */
  balance = 0;
  sol = 0;
  /** What the wallet is being asked to do right now. */
  busy: string | null = null;
  table: TableMarkets | null = null;
  odds: TableOdds | null = null;
  /** Collateral paid out by this wallet's claim at the current table. */
  claimed: number | null = null;
  /** The arena's fee on a bet, as the dealer announces it. Null when there is none. */
  fee: PlatformFee | null = null;
  /** The dealer asked for a fee this page will not pay: betting is refused. */
  feeRefused = false;

  private connection: Connection | null = null;
  private reader: Arena | null = null;
  private signer: Arena | null = null;
  private tableId: string | null = null;
  private opening = false;
  private unwatch: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Raw "wins" shares per seat, and what this browser paid for them. */
  private shares: number[] = [];
  private costs: number[] = [];

  constructor(private readonly changed: () => void) {}

  // --- set-up -------------------------------------------------------------------

  /** Point at the cluster and collateral the dealer is running on. */
  bind(config: LiveConfig): void {
    this.readFee(config);
    if (this.config?.rpcUrl === config.rpcUrl && this.config.collateralMint === config.collateralMint) {
      this.config = config;
      return;
    }
    this.config = config;
    const arenaConfig = loadConfig({ ARENA_CLUSTER: config.cluster, ARENA_RPC_URL: config.rpcUrl, ARENA_COLLATERAL: config.collateralMint });
    this.connection = new Connection(config.rpcUrl, "confirmed");
    this.reader = arenaReadOnly(arenaConfig, this.connection);
    this.signer = null;
  }

  /**
   * The fee comes from the dealer, and a bet pays it to whatever address the
   * dealer names, so it is capped here and always shown on the slip before signing.
   */
  private readFee(config: LiveConfig): void {
    const bps = config.platformFeeBps ?? 0;
    if (!(bps > 0) || !config.treasury) {
      this.fee = null;
      this.feeRefused = false;
      return;
    }
    if (this.fee?.bps === bps && this.fee.treasury.toBase58() === config.treasury) return;
    try {
      if (!Number.isInteger(bps) || bps > MAX_PLATFORM_FEE_BPS) throw new Error("fee above the cap");
      this.fee = { bps, treasury: new PublicKey(config.treasury) };
      this.feeRefused = false;
    } catch {
      this.fee = null;
      this.feeRefused = true;
    }
  }

  /** Cluster clock minus this machine's, in seconds: pool liquidity depends on the time left. */
  setClock(skew: number): void {
    if (this.reader) this.reader.clockSkew = skew;
    if (this.signer) this.signer.clockSkew = skew;
  }

  private now(): number {
    return this.reader ? arenaNow(this.reader) : Math.floor(Date.now() / 1000);
  }

  // --- wallet -------------------------------------------------------------------

  async restore(): Promise<void> {
    const wallet = await reconnectWallet();
    if (wallet && !this.wallet) await this.adopt(wallet);
  }

  async connect(kind: WalletKind): Promise<Receipt> {
    try {
      await this.adopt(await connectWallet(kind));
    } catch (err) {
      return { ok: false, message: explain(err) };
    }
    // A brand-new guest has nothing to bet with: fetch its test funds straight away.
    if (this.config?.faucet && (this.sol < 0.01 || this.balance < 1)) return this.faucet();
    return { ok: true, message: `${this.wallet?.label} wallet connected` };
  }

  private async adopt(wallet: ArenaWallet): Promise<void> {
    if (!this.reader || !this.connection) throw new Error("Not connected to a table yet");
    this.wallet = wallet;
    this.signer = arenaFromProvider(new AnchorProvider(this.connection, wallet, { commitment: "confirmed" }), this.reader.config);
    this.signer.clockSkew = this.reader.clockSkew;
    this.shares = [];
    this.claimed = null;
    this.loadCosts();
    this.changed();
    await this.refresh();
  }

  async disconnect(): Promise<void> {
    const wallet = this.wallet;
    this.wallet = null;
    this.signer = null;
    this.balance = 0;
    this.sol = 0;
    this.shares = [];
    this.costs = [];
    this.claimed = null;
    forgetWallet();
    this.changed();
    await wallet?.disconnect().catch(() => {});
  }

  /** Test funds from the dealer: SOL for fees and token accounts, collateral to bet with. */
  async faucet(): Promise<Receipt> {
    const wallet = this.wallet;
    if (!wallet || !this.config) return { ok: false, message: "Connect a wallet first" };
    this.busy = "Fetching test funds…";
    this.changed();
    try {
      const grant = await requestFaucet(wallet.publicKey.toBase58());
      await this.refresh();
      if (!grant.signature) return { ok: true, message: "This wallet already has test funds" };
      const parts = [grant.usdc > 0 ? `${grant.usdc.toFixed(2)} ${this.config.collateralSymbol}` : "", grant.sol > 0 ? `${grant.sol} SOL` : ""].filter(Boolean);
      return { ok: true, message: `Received ${parts.join(" and ")}`, link: explorerTx(grant.signature, this.config.cluster) };
    } catch (err) {
      return { ok: false, message: explain(err) };
    } finally {
      this.busy = null;
      this.changed();
    }
  }

  // --- the table's markets --------------------------------------------------------

  /** Find the table's markets on chain and start following their pools. Safe to call repeatedly. */
  async openTable(tableId: string): Promise<void> {
    if (!this.reader || !this.config || this.opening || (this.tableId === tableId && this.table)) return;
    if (this.tableId !== tableId) this.closeTable();
    this.tableId = tableId;
    this.opening = true;
    try {
      const reader = this.reader;
      const table = await fetchTableMarkets(reader, new PublicKey(this.config.authority), tableId);
      if (!table || this.tableId !== tableId) return;
      this.table = table;
      this.loadCosts();
      const take = (odds: TableOdds) => {
        if (this.table !== table) return;
        this.odds = odds;
        this.changed();
      };
      this.unwatch = watchTableOdds(reader, table, take, () => {});
      // Websocket notifications can be missed: re-read on a slow timer as well.
      this.timer = setInterval(() => {
        void getTableOdds(reader, table).then(take, () => {});
        void this.refresh();
      }, 10_000);
      void this.refresh();
    } catch {
      // the caller tries again on its next pass
    } finally {
      this.opening = false;
    }
  }

  closeTable(): void {
    this.unwatch?.();
    this.unwatch = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.table = null;
    this.tableId = null;
    this.odds = null;
    this.shares = [];
    this.costs = [];
    this.claimed = null;
  }

  /** Balance, SOL and positions of the connected wallet. */
  async refresh(): Promise<void> {
    const { wallet, reader, connection, table } = this;
    if (!wallet || !reader || !connection) return;
    try {
      const [lamports, balance, positions] = await Promise.all([
        connection.getBalance(wallet.publicKey),
        collateralBalance(reader, wallet.publicKey),
        table ? getPositions(reader, table, wallet.publicKey) : Promise.resolve([]),
      ]);
      if (this.wallet !== wallet || this.table !== table) return;
      this.sol = lamports / LAMPORTS_PER_SOL;
      this.balance = balance;
      if (table) {
        this.shares = table.legs.map((leg) => positions.find((p) => p.market.equals(leg.market))?.yes ?? 0);
      }
      this.changed();
    } catch {
      // keep the last known numbers; the next refresh will correct them
    }
  }

  // --- what the board shows ---------------------------------------------------------

  get explorer(): string | null {
    return this.table && this.config ? explorerAccount(this.table.group, this.config.cluster) : null;
  }

  /** True once every market of the table is resolved on chain. */
  get resolved(): boolean {
    return this.odds !== null && this.odds.agents.every((a) => a.resolved);
  }

  /** Whole "wins" shares the wallet holds on a seat. Each pays 1 if that agent wins. */
  sharesOf(seat: number): number {
    return (this.shares[seat] ?? 0) / USDC_UNIT;
  }

  view(seat: number): LegView {
    const legs = this.odds?.agents;
    const shares = this.sharesOf(seat);
    const cost = this.costs[seat] ?? 0;
    if (!legs) return { price: 0.25, prob: 0.25, shares, cost, value: shares * 0.25 };
    const sum = legs.reduce((acc, l) => acc + l.priceYes, 0) || 1;
    const leg = snapshotAt(legs[seat], this.now());
    let value = shares * leg.priceYes;
    if (shares > 0 && leg.open) value = quoteSell(leg, "yes", this.shares[seat]).usdcOut / USDC_UNIT;
    return { price: leg.priceYes, prob: leg.priceYes / sum, shares, cost, value };
  }

  quote(seat: number, stake: number): LiveQuote | null {
    const leg = this.odds?.agents[seat];
    if (!leg || !(stake > 0)) return null;
    const snap = snapshotAt(leg, this.now());
    if (!snap.open) return null;
    const total = Math.round(stake * USDC_UNIT);
    const platformFee = this.fee ? platformFeeOf(total, this.fee.bps) : 0;
    const q = quoteBuy(snap, "yes", total - platformFee);
    if (q.sharesOut <= 0) return null;
    return {
      stake,
      fee: q.fee / USDC_UNIT,
      platformFee: platformFee / USDC_UNIT,
      shares: q.sharesOut / USDC_UNIT,
      avgPrice: total / q.sharesOut,
      priceBefore: q.priceBefore,
      priceAfter: q.priceAfter,
    };
  }

  // --- transactions -----------------------------------------------------------------

  private async send(action: () => Promise<Receipt>): Promise<Receipt> {
    if (this.busy) return { ok: false, message: "One transaction at a time" };
    this.busy = this.wallet?.kind === "guest" ? "Sending…" : "Confirm in Wallet…";
    this.changed();
    try {
      return await action();
    } catch (err) {
      return { ok: false, message: explain(err) };
    } finally {
      this.busy = null;
      this.changed();
      void this.refresh();
    }
  }

  bet(seat: number, stake: number): Promise<Receipt> {
    const { signer, table, config } = this;
    if (!signer || !table || !config) return Promise.resolve({ ok: false, message: "Connect a wallet to bet" });
    if (stake > this.balance + 1e-9) return Promise.resolve({ ok: false, message: "Not enough balance" });
    if (this.feeRefused) return Promise.resolve({ ok: false, message: "This table asks for a fee above the limit. No bet was sent." });
    const fee = this.fee ?? undefined;
    return this.send(async () => {
      const { signature, quote } = await betOnAgent(signer, table, seat, stake, undefined, fee);
      this.costs[seat] = (this.costs[seat] ?? 0) + stake;
      this.saveCosts();
      const shares = quote.sharesOut / USDC_UNIT;
      return {
        ok: true,
        message: `${shares.toFixed(2)} shares of ${table.legs[seat].agent} at ${((stake / shares) * 100).toFixed(1)}¢`,
        link: explorerTx(signature, config.cluster),
      };
    });
  }

  cashOut(seat: number): Promise<Receipt> {
    const { signer, table, config } = this;
    if (!signer || !table || !config) return Promise.resolve({ ok: false, message: "Connect a wallet first" });
    return this.send(async () => {
      const { signature, quote } = await cashOut(signer, { market: table.legs[seat].market });
      this.costs[seat] = 0;
      this.saveCosts();
      return {
        ok: true,
        message: `Cashed out ${table.legs[seat].agent} for ${(quote.usdcOut / USDC_UNIT).toFixed(2)}`,
        link: explorerTx(signature, config.cluster),
      };
    });
  }

  /** After settlement: winning shares pay 1 each, losing shares are burned. */
  claim(): Promise<Receipt> {
    const { signer, table, config } = this;
    if (!signer || !table || !config) return Promise.resolve({ ok: false, message: "Connect a wallet first" });
    return this.send(async () => {
      const r = await claimTable(signer, table);
      if (r.claimedMarkets === 0) return { ok: false, message: "Nothing to claim yet" };
      this.claimed = (this.claimed ?? 0) + r.usdcReceived;
      return {
        ok: true,
        message: `Claimed ${r.usdcReceived.toFixed(2)} ${config.collateralSymbol}`,
        link: explorerTx(r.signatures[r.signatures.length - 1], config.cluster),
      };
    });
  }

  // --- what this browser paid, kept so a reload still shows it ----------------------------

  private costKey(): string | null {
    return this.tableId && this.wallet ? `agent-arena:cost:${this.tableId}:${this.wallet.publicKey.toBase58()}` : null;
  }

  private loadCosts(): void {
    this.costs = [];
    const key = this.costKey();
    if (!key) return;
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? "[]") as unknown;
      if (Array.isArray(saved)) this.costs = saved.map((n) => Number(n) || 0);
    } catch {
      // nothing saved
    }
  }

  private saveCosts(): void {
    const key = this.costKey();
    if (key) localStorage.setItem(key, JSON.stringify(this.costs));
  }
}
