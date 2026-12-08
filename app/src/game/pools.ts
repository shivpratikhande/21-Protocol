/**
 * Demo pools: the same pm-AMM curve the on-chain program uses, held in memory
 * with play money so the table can be watched and bet on with no wallet.
 *
 *   P(YES) = Phi((y - x) / L_eff)        L_eff = L_0 * sqrt(seconds until betting closes)
 *
 * A live table does not use this file: `src/live/markets.ts` reads the same
 * quantities from the real markets on Solana through `@agent-arena/markets`.
 */
import { capitalPhi, estimateSwapOutput, phi, phiInv, priceFromReserves } from "@pm-amm/sdk/math";

/** pm-AMM swap fee on the USDC leg. */
export const FEE = 0.02;

export interface Pool {
  lZero: number;
  /** YES / NO reserves as of `rem`. */
  x: number;
  y: number;
  /** Seconds until betting closes, at the last time the pool was touched. */
  rem: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const lEff = (p: Pool, rem = p.rem) => p.lZero * Math.sqrt(Math.max(rem, 1));
const curve = (z: number) => z * capitalPhi(z) + phi(z);

/** Seed a pool at `prob` so its larger reserve equals `budget` (how the program bootstraps a leg). */
export function seedPool(budget: number, prob: number, rem: number): Pool {
  const z = phiInv(prob);
  const g = curve(z);
  const L = budget / Math.max(g, g - z);
  return { lZero: L / Math.sqrt(Math.max(rem, 1)), x: L * (g - z), y: L * g, rem };
}

/** Advance the clock: liquidity decays, reserves scale with it, the price does not move. */
export function touch(p: Pool, rem: number): void {
  const scale = lEff(p, rem) / lEff(p);
  p.x *= scale;
  p.y *= scale;
  p.rem = rem;
}

export const priceOf = (p: Pool): number => priceFromReserves(p.x, p.y, lEff(p));

/** Other traders moving the market to a new consensus price. */
export function setPrice(p: Pool, target: number): void {
  const L = lEff(p);
  const z = phiInv(clamp(target, 0.012, 0.988));
  const g = curve(z);
  p.y = L * g;
  p.x = L * (g - z);
}

export interface BuyQuote {
  stake: number;
  fee: number;
  shares: number;
  avgPrice: number;
  priceBefore: number;
  priceAfter: number;
}

export function quoteBuy(p: Pool, stake: number): BuyQuote {
  const fee = stake * FEE;
  const est = estimateSwapOutput(p.x, p.y, lEff(p), stake - fee, "yes");
  return {
    stake,
    fee,
    shares: est.output,
    avgPrice: est.output > 0 ? stake / est.output : 0,
    priceBefore: priceOf(p),
    priceAfter: est.priceAfter,
  };
}

/** Buy YES with `stake` USDC; mutates the pool and returns what was bought. */
export function buy(p: Pool, stake: number): BuyQuote {
  const q = quoteBuy(p, stake);
  const net = stake - q.fee;
  p.y += net;
  p.x -= q.shares - net;
  return q;
}

/** USDC received for selling `shares` back to the pool, after the fee. */
export function quoteSell(p: Pool, shares: number): number {
  const L = lEff(p);
  const z = Math.max(-6, (p.y - p.x) / L - shares / L);
  return Math.max(0, p.y - L * curve(z)) * (1 - FEE);
}

export function sell(p: Pool, shares: number): number {
  const L = lEff(p);
  const z = Math.max(-6, (p.y - p.x) / L - shares / L);
  const g = curve(z);
  const gross = Math.max(0, p.y - L * g);
  p.y = L * g;
  p.x = L * (g - z);
  return gross * (1 - FEE);
}

/**
 * What a sharp crowd would believe: each agent's chance of finishing first,
 * estimated by simulating the hands that are left. Agents see the same cards, so
 * their results are strongly correlated; what differs is how much they stake.
 */
export function winChances(chips: number[], handsLeft: number, swing: number[], random: () => number): number[] {
  const n = chips.length;
  if (handsLeft <= 0) {
    const best = Math.max(...chips);
    const first = chips.indexOf(best);
    return chips.map((_, i) => (i === first ? 1 : 0));
  }
  const gauss = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const wins = new Array<number>(n).fill(0);
  const samples = 500;
  const root = Math.sqrt(handsLeft);
  const shared = Math.sqrt(0.55);
  const own = Math.sqrt(0.45);
  for (let s = 0; s < samples; s++) {
    const common = gauss();
    let best = -Infinity;
    let who = 0;
    for (let i = 0; i < n; i++) {
      const final = chips[i] + swing[i] * root * (shared * common + own * gauss());
      if (final > best) {
        best = final;
        who = i;
      }
    }
    wins[who]++;
  }
  const floor = 0.015;
  const raw = wins.map((w) => Math.max(w / samples, floor));
  const sum = raw.reduce((a, b) => a + b, 0);
  return raw.map((r) => r / sum);
}
