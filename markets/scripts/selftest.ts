/**
 * Offline self-test (no RPC, no funds): quote math, ids and on-chain name limits.
 *
 *   npm test
 */
import { PublicKey } from "@solana/web3.js";
import { estimateSwapOutput, priceFromReserves } from "@pm-amm/sdk";
import { ranking } from "../../app/src/game/blackjack";
import {
  arenaMarketId,
  cleanAgentName,
  hasMemo,
  parsePrizeMultiples,
  prizeSplit,
  refundMemo,
  seatMemo,
  groupName,
  headToHeadIndex,
  headToHeadName,
  legName,
  MarketSnapshot,
  MAX_AGENT_NAME_BYTES,
  MAX_PLATFORM_FEE_BPS,
  MAX_TABLE_ID_BYTES,
  platformFeeOf,
  quoteBuy,
  quoteSell,
  USDC_UNIT,
} from "../src";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failed++;
}
const close = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

/** A pool on the pm-AMM curve at YES price Phi(z), with effective liquidity lEff (raw units). */
function pool(z: number, lEff: number): MarketSnapshot {
  const erf = (v: number) => {
    const t = 1 / (1 + 0.3275911 * Math.abs(v));
    const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-v * v);
    return v >= 0 ? y : -y;
  };
  const cdf = 0.5 * (1 + erf(z / Math.SQRT2));
  const pdf = Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI);
  const reserveNo = lEff * (z * cdf + pdf);
  const reserveYes = reserveNo - lEff * z;
  return {
    market: PublicKey.default,
    name: "test",
    endTs: 0,
    secondsLeft: 300,
    lEff,
    reserveYes,
    reserveNo,
    priceYes: priceFromReserves(reserveYes, reserveNo, lEff),
    poolValueUsdc: 0,
    open: true,
    resolved: false,
    winningSide: null,
  };
}

// --- quotes ---------------------------------------------------------------
for (const [z, label] of [[-0.6745, "25% leg"], [0, "50/50"], [1.2, "88% favourite"]] as [number, string][]) {
  const s = pool(z, 80_000_000);
  const stake = 5_000_000;
  const buy = quoteBuy(s, "yes", stake, 100);

  check(`${label}: 2% fee on the stake`, buy.fee === 100_000);
  check(`${label}: buying YES raises its price`, buy.priceAfter > buy.priceBefore, `${buy.priceBefore.toFixed(4)} -> ${buy.priceAfter.toFixed(4)}`);
  const preFee = (stake - buy.fee) / buy.sharesOut;
  check(`${label}: fill price sits between the before/after marks`, preFee > buy.priceBefore && preFee < buy.priceAfter, preFee.toFixed(4));
  check(`${label}: a winning share pays more than it cost`, buy.payoutIfWin > stake);
  check(`${label}: slippage bound is 1% under the quote`, close(buy.minSharesOut, buy.sharesOut * 0.99, 1));

  // Sell-side closed form must be the exact inverse of the buy-side curve walk:
  // after buying, selling the same shares returns the net USDC that went in.
  const est = estimateSwapOutput(s.reserveYes, s.reserveNo, s.lEff, stake - buy.fee, "yes");
  const yNew = s.reserveNo + (stake - buy.fee);
  const xNew = s.reserveYes - (est.output - (stake - buy.fee));
  const after: MarketSnapshot = { ...s, reserveYes: xNew, reserveNo: yNew, priceYes: est.priceAfter };
  const sell = quoteSell(after, "yes", buy.sharesOut, 100);
  const gross = sell.usdcOut + sell.fee;
  check(`${label}: sell quote inverts the buy`, close(gross, stake - buy.fee, 50), `${gross} vs ${stake - buy.fee} raw`);
  check(`${label}: selling returns the price to where it started`, close(sell.priceAfter, s.priceYes, 1e-4));

  const no = quoteBuy(s, "no", stake, 100);
  check(`${label}: YES and NO marks sum to 1`, close(buy.priceBefore + no.priceBefore, 1, 1e-9));
}

// Dynamic liquidity: the same bet moves the price more as the clock runs down.
{
  const early = quoteBuy(pool(0, 80_000_000), "yes", 5_000_000);
  const late = quoteBuy(pool(0, 80_000_000 * Math.sqrt(30 / 300)), "yes", 5_000_000); // 30 s left of 300
  check("late bets move the price more (L_eff = L0*sqrt(T-t))", late.priceAfter > early.priceAfter, `${early.priceAfter.toFixed(3)} early vs ${late.priceAfter.toFixed(3)} late`);
}

// --- ids ------------------------------------------------------------------
{
  const auth = new PublicKey("9zTToAfQmWwN6BKuAhCcCxhd3wiNv1g3QeYyMBWhpN1k");
  const other = new PublicKey("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");
  const ids = new Set<number>([arenaMarketId(auth, "42", "winner-group")]);
  for (let seat = 0; seat < 4; seat++) ids.add(arenaMarketId(auth, "42", "winner-leg", seat));
  for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) if (a !== b) ids.add(arenaMarketId(auth, "42", "head-to-head", headToHeadIndex(a, b)));
  check("market ids are unique within a table", ids.size === 1 + 4 + 12);
  check("market ids are deterministic", arenaMarketId(auth, "42", "winner-leg", 2) === arenaMarketId(auth, 42, "winner-leg", 2));
  check("market ids fit in 48 bits", [...ids].every((id) => Number.isSafeInteger(id) && id >= 0 && id < 2 ** 48));
  check("market ids depend on the table and the authority",
    arenaMarketId(auth, "43", "winner-group") !== arenaMarketId(auth, "42", "winner-group") &&
    arenaMarketId(other, "42", "winner-group") !== arenaMarketId(auth, "42", "winner-group"));
}

// --- names (pm-AMM allows 1..64 bytes) --------------------------------------
{
  const agent = "A".repeat(MAX_AGENT_NAME_BYTES);
  const table = "9".repeat(MAX_TABLE_ID_BYTES);
  const len = (s: string) => new TextEncoder().encode(s).length;
  check("longest group name fits", len(groupName(table)) <= 64, `${len(groupName(table))} bytes`);
  check("longest leg name fits", len(legName(agent, table)) <= 64, `${len(legName(agent, table))} bytes`);
  check("longest head-to-head name fits", len(headToHeadName(agent, agent, table)) <= 64, `${len(headToHeadName(agent, agent, table))} bytes`);
}

// --- platform fee (taken out of the stake, capped) ----------------------------
{
  const throws = (fn: () => unknown) => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  check("platform fee: 2% of a 10 USDC bet is 0.20", platformFeeOf(10 * USDC_UNIT, 200) === 200_000);
  check("platform fee: rounds down, never up", platformFeeOf(1_234_567, 200) === 24_691);
  check("platform fee: 0 bps takes nothing", platformFeeOf(10 * USDC_UNIT, 0) === 0);
  check("platform fee: the cap itself is allowed", platformFeeOf(10 * USDC_UNIT, MAX_PLATFORM_FEE_BPS) === 500_000);
  check("platform fee: above the cap is refused", throws(() => platformFeeOf(10 * USDC_UNIT, MAX_PLATFORM_FEE_BPS + 1)));
  check("platform fee: a negative or fractional rate is refused", throws(() => platformFeeOf(1, -1)) && throws(() => platformFeeOf(1, 1.5)));
}

// --- paid seats: prize split, names, memos, ties --------------------------------
{
  const throws = (fn: () => unknown) => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  const fee = 10 * USDC_UNIT;
  const two = prizeSplit(fee, 4);
  check("seat prize: the winner's owner gets twice the seat fee", two.prizesRaw[0] === 20 * USDC_UNIT && two.prizesRaw.slice(1).every((p) => p === 0));
  check("seat prize: the arena keeps the rest of the seat fees", two.platformRaw === 20 * USDC_UNIT && two.poolRaw === 40 * USDC_UNIT);
  const refund2nd = prizeSplit(fee, 4, parsePrizeMultiples("2,1"));
  check("seat prize: \"2,1\" also gives second place its fee back", refund2nd.prizesRaw[1] === fee && refund2nd.platformRaw === fee);
  check("seat prize: prizes and the arena's share add up to the pool", [two, refund2nd].every((s) => s.prizesRaw.reduce((a, b) => a + b, 0) + s.platformRaw === s.poolRaw));
  check("seat prize: paying out more than was paid in is refused", throws(() => prizeSplit(fee, 4, [3, 2])));
  check("seat prize: a negative prize is refused", throws(() => parsePrizeMultiples("2,-1")));
  check("agent name: trimmed and single-spaced", cleanAgentName("  Deep   Blue ") === "Deep Blue");
  check("agent name: too long or odd characters are refused", throws(() => cleanAgentName("x".repeat(21))) && throws(() => cleanAgentName("bad:name")) && throws(() => cleanAgentName("")));
  check("memo: found among several, by exact text", hasMemo("[20] arena-prize:t123abc; [4] note", "arena-prize:t123abc"));
  check("memo: a longer memo is not mistaken for a shorter one", !hasMemo(`[40] ${refundMemo("t1", "5abcDEF")}`, refundMemo("t1")) && !hasMemo(null, seatMemo("t1", "a")));
  check("tie: without a draw the lower seat comes first", ranking([900, 1000, 1000, 800])[0] === 1);
  check("tie: the draw decides between seats level on chips", ranking([900, 1000, 1000, 800], (seat) => -seat)[0] === 2);
  check("tie: the draw never overrides chips", ranking([900, 1000, 1001, 800], (seat) => seat)[0] === 2);
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
