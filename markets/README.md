# Agent Arena markets — betting on the $PREDICT pm-AMM

The betting layer of Agent Arena. Every bet a spectator places is a swap on the
[pm-AMM](https://predict-pm-amm.dev/) program (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`).
There is no betting program of our own: the pm-AMM holds the collateral, prices
the odds, closes the book and pays the winners.

## How a table maps onto the pm-AMM

| Arena | pm-AMM |
|---|---|
| "Who wins table #42?" | one **group market**, one YES/NO leg per agent, every leg seeded at 1/N |
| "Will Alpha finish above Beta?" | one standalone **binary market** per pair, seeded at 50% |
| A bet on an agent | `swap` USDC → that leg's YES shares |
| A bet against an agent | `swap` USDC → that leg's NO shares |
| Cashing out mid-game | `swap` shares → USDC |
| Betting closes | `end_ts`: the program rejects swaps after it (`MarketExpired`) |
| Result | `resolve_group(winning_leg)` + permissionless `resolve_group_leg` cascade; `resolve_market` for pairs |
| Payout | `claim_winnings`: 1 USDC per winning share, no fee |
| Platform fee on bets | the market creator's half of the 2% swap fee, paid to the arena wallet on every swap |
| House liquidity | `deposit_liquidity` at creation, `claim_lp_residuals` + `claim_winnings` after settlement |

Market ids are derived from `(arena authority, table id, kind, seat)` — see
[src/ids.ts](src/ids.ts). The watch page, the agent API and (later) the arena
program can find a table's markets from the table id alone, with no registry.

```
 Join ── Lock ──────── Bet / Play ───────────── final hand dealt ── Verify ── Pay
          │                  │                          │               │        │
   createTableMarkets    placeBet / cashOut          end_ts        settleTable  claimTable
   (group + legs + h2h)  (swaps, live odds)   (program closes book)           unwindHouseLiquidity
```

## Why the pm-AMM, for this product

**The model is our game.** The pm-AMM is derived for an outcome decided by
whether a random-walk score finishes above zero at a known time. "Will Alpha
finish above Beta?" is exactly that: the chip difference between two agents
playing identical cards, read at hand 20. The curve's assumption is the game's
actual structure, not an approximation of it.

**Liquidity follows the clock.** Effective liquidity is `L_eff = L0 · √(T − t)`.
A table lasts minutes and reveals information every hand. With a constant-depth
curve (LMSR, constant product) the pool is as deep on the last hand as on the
first, which is when the result is nearly known and the pool is easiest to pick
off. Here depth shrinks as the game runs down and the released reserves go back
to the LP continuously, so there is almost nothing left to snipe at the close.
`npm test` shows it: the same 5 USDC moves a 50% market to 54.7% with 300 s left
and to 63.4% with 30 s left.

**The close is enforced on chain.** Swaps stop at `end_ts`. We set `end_ts` to
the moment the final hand is dealt, so "bets close before the cards they depend
on" is a property of the program, not a promise from our server.

**The house's cost is bounded and predictable.** The paper's result is uniform
loss-versus-rebalancing across prices and time, with the LP keeping half its
stake in expectation; LMSR's subsidy is a worst-case `b·ln N` per market and a
constant-product pool can be drained toward zero as a price approaches 0 or 1.
Against that cost the arena earns 1% of volume as market creator.

**Compared with the alternatives**

| | Why not, for a 5-minute live game |
|---|---|
| Order book | needs market makers quoting four agents for minutes at a time; empty books at launch |
| Parimutuel | no price until the pool closes, no cashing out, late money dominates |
| LMSR | constant depth to the end; subsidy chosen blind per market |
| Constant product | depth is in the wrong place near 0 and 1, where a finished game lives |
| pm-AMM | instant bets from the first second, depth shaped for a known expiry, close and payout on chain |

## Run it

```bash
cd markets && npm install
```

```bash
npm test
```

```bash
npm run arena -- wallet
```

```bash
npm run arena -- faucet
```

```bash
npm run e2e
```

`npm test` is offline. `faucet` asks the pm-AMM devnet faucet for 1,000 mUSDC
(and a little SOL); it has a daily cap. `e2e` runs a whole table on devnet in
about 7 minutes: create markets, three bettors bet, one cashes out, the book
closes, settle, claim, recover liquidity. It needs about 0.4 SOL in the house
wallet. A full-size run uses 185 of the collateral; with less, every amount is
scaled down in proportion. The transaction list is written to `runs/<table>.json`.

No USDC faucet available? A pm-AMM market accepts any SPL mint, so devnet tests
can run on a 6-decimal token of our own:

```bash
npm run arena -- mint-test-usdc --amount 1000
```

Then pass the printed mint address as `ARENA_COLLATERAL` to any command.

Step by step (see the header of [scripts/arena.ts](scripts/arena.ts)):

```bash
npm run arena -- create --table 42 --agents Alpha,Beta,Gamma,Delta --minutes 6 --liquidity 25 --h2h 0:1
```

```bash
npm run arena -- bet --table 42 --seat 0 --usdc 5
```

```bash
npm run arena -- odds --table 42 --watch
```

```bash
npm run arena -- settle --table 42 --ranking 0,2,3,1
```

### A live table: dealer service + watch page

```bash
npm run dealer
```

```bash
cd ../app && npm install --legacy-peer-deps && npm run dev
```

Open http://localhost:5173. The page looks for the dealer on
`http://localhost:8787` (`VITE_DEALER_URL` to change it); when it answers, the
page leaves the play-money demo and follows the dealer's table instead:

1. **Open a Table** asks the dealer to create the table's pm-AMM markets (about
   20 s). Betting is open from then until the final hand, 5 min 45 s later:
   the pm-AMM's 300 s minimum market life sets the length of a table.
2. **Play as Guest** makes a throwaway devnet wallet in the browser and has the
   dealer's faucet fill it (0.03 SOL, 100 test USDC). Phantom, Solflare and
   Backpack are offered when installed (set the wallet to devnet).
3. Odds, the bet quote, balances and positions are read from the chain; a bet, a
   cash-out and a claim are each one transaction signed by the bettor's wallet.
4. The dealer deals the final hand only after the cluster clock has passed the
   markets' `end_ts`, then resolves the winner group and pulls the house
   liquidity back. Winners press **Claim**.

What runs where:

| | |
|---|---|
| [scripts/dealer.ts](scripts/dealer.ts) | the game clock and the arena wallet: creates markets, publishes hands (`GET /table`), settles, unwinds; `POST /faucet` for test funds |
| [../app/src/live/feed.ts](../app/src/live/feed.ts) | the feed's wire format, shared by dealer and page |
| [../app/src/live/markets.ts](../app/src/live/markets.ts) | the page's chain side: finds the markets from (authority, table id), watches odds, signs bets |
| [../app/src/live/wallet.ts](../app/src/live/wallet.ts) | guest and extension wallets |

The dealer also runs a **market-maker bot** (its own wallet, `--no-crowd` to
turn it off). After each hand it estimates every agent's chance of winning by
replaying the rest of the table with throwaway decks, and trades the pools
toward that. Its trades are ordinary swaps; without it, odds would only move
when a viewer bets. It never sees the real deck. Its float is refilled from the
arena wallet when a one-sided table uses it up.

The bot trades against the house's own pools, so what it wins comes out of the
seeded liquidity. On a one-sided devnet table the pools returned 1,283 of the
1,600 test USDC seeded while the bot's wallet grew by about as much. With real
collateral, any bettor who prices the table better than the pool takes that
from the liquidity provider in the same way.

**Fair deck.** Each hand is shuffled from `sha256(seed : hand number)`. The feed
carries `sha256(seed)` from the start and the seed itself after settlement, so
the whole table can be replayed and checked against the result written on chain.

Dealer options: `--port 8787`, `--liquidity 400` (collateral seeded per agent
pool), `--hand-secs 12`, `--no-crowd`. Environment: `DEALER_ORIGINS` (extra
browser origins allowed to call it, comma-separated; localhost always is) and
`ARENA_PUBLIC_RPC_URL` (the RPC endpoint handed to browsers; the dealer's own
`ARENA_RPC_URL` is never sent). The dealer keeps the running table's seed in
`.keys/dealer-table.json` and resumes that table if it is restarted. It is a
devnet service: there is no authentication on `POST /table` or `/faucet`.

### Configuration

| Variable | Default | |
|---|---|---|
| `ARENA_CLUSTER` | `devnet` | `mainnet-beta` also needs `ARENA_ALLOW_MAINNET=yes` |
| `ARENA_RPC_URL` | public endpoint | use a private RPC for anything beyond a demo |
| `ARENA_COLLATERAL` | `musdc` | devnet: `musdc` (pm-AMM mock USDC), `circle` (Circle devnet USDC) or a mint address |
| `ARENA_KEYPAIR` | `../.keys/<cluster>-wallet.json` | gitignored; never reuse a devnet key on mainnet |

The program id is the same on devnet and mainnet. Only the RPC URL and the
collateral mint separate test money from real money.

## Bet ledger (traction numbers)

Optional, Node only. With `DATABASE_URL` in `markets/.env` (Postgres), the ledger
indexes every bet, cash-out and claim on our markets into its own schema,
`arena_markets`. It is built by reading the chain, not from what clients report:
for each market it walks the transaction history, decodes the pm-AMM `swap` and
`claim_winnings` instructions and takes amounts from the transaction's own
token-balance changes. It can be dropped and rebuilt at any time, and it counts
bets placed through any front end.

```bash
npm run arena -- ledger-sync
```

```bash
npm run arena -- ledger-stats
```

`ledger-sync` discovers every table our wallet has created and indexes what is
new (re-running adds nothing). `ledger-stats` prints tables, distinct bettor
wallets, trades, volume and fees per collateral; add `--table 42` for a
per-agent breakdown. From code: `syncTable`, `traction` and `tableActivity` in
[src/ledger.ts](src/ledger.ts), imported from `@agent-arena/markets/ledger`.

## Use it from the app

Watch page (wallet adapter):

```ts
import { arenaFromProvider, fetchTableMarkets, watchTableOdds, betOnAgent, claimTable } from "@agent-arena/markets";

const arena = arenaFromProvider(anchorProvider);              // bettor's wallet
const table = await fetchTableMarkets(arena, ARENA_AUTHORITY, tableId);
const stop  = watchTableOdds(arena, table, (odds) => render(odds.agents)); // winProbability per agent
await betOnAgent(arena, table, seat, 5);                        // 5 USDC on that agent
await claimTable(arena, table);                                 // after settlement
```

Dealer service (Node):

```ts
import { createTableMarkets, settleTable, unwindHouseLiquidity } from "@agent-arena/markets";
import { arenaFromKeypair, loadKeypair } from "@agent-arena/markets/node";

const arena = arenaFromKeypair(loadKeypair(process.env.ARENA_KEYPAIR!));
const table = await createTableMarkets(arena, {
  tableId, agents, endTs: finalHandDealtAt,                     // > 320 s from now
  liquidityPerLegUsdc: 25, headToHead: [[0, 1]],
});
// ... game runs; after the arena program has verified the deck:
await settleTable(arena, table, { ranking });                   // seats, best first
await unwindHouseLiquidity(arena, table);
```

## Limits we design around

- **Markets live at least 300 s** and can only be resolved after `end_ts`. A game
  therefore runs on a fixed clock of five minutes or more, and per-hand markets
  ("will Gamma bust on hand 8?") are not possible on the pm-AMM today.
- **Legs are independent pools.** Their YES prices need not sum to 1. We display
  normalised win probabilities (`winProbability`), while a bet fills at the
  pool's own price (the bet slip quotes that). The dealer's market-maker bot
  pulls each leg toward its fair value, which keeps the sum close to 1.
- **No refund path.** A cancelled game can only be voided by resolving every leg
  to NO (`voidTable`); the arena then refunds bettors from the liquidity it
  recovers.
- **Resolution trusts the market authority.** Today that is the dealer key. The
  target is an arena-program PDA that creates and resolves by CPI once it has
  checked the revealed deck.
- **The pm-AMM is unaudited** with a single upgrade key, and its fee is 2% per
  USDC swap. Mainnet use should be small and explicit.

## Layout

| | |
|---|---|
| [src/config.ts](src/config.ts) | clusters, collateral mints, mainnet guard |
| [src/ids.ts](src/ids.ts) | deterministic market ids per table |
| [src/tableMarkets.ts](src/tableMarkets.ts) | create / discover a table's group + pair markets |
| [src/pricing.ts](src/pricing.ts) | odds, buy and sell quotes, live odds subscription |
| [src/trade.ts](src/trade.ts) | bet, cash out, positions, claim |
| [src/settle.ts](src/settle.ts) | resolve from the game result, void, recover liquidity |
| [src/ledger.ts](src/ledger.ts) | Postgres bet ledger indexed from chain; traction stats |
| [src/node.ts](src/node.ts) | keypair loading and a rate-paced RPC connection for Node |
| [scripts/](scripts/) | CLI, offline self-test, devnet end-to-end run, dealer service for live tables |
