import { useEffect, useRef, useState, type CSSProperties } from "react";
import { HANDS_PER_GAME, type Card } from "../game/blackjack";
import { arena, type ArenaState, type LiveView, type Phase, type Receipt } from "../game/store";
import { AgentLogs } from "./AgentLogs";
import { Corners, Crown, GoldDefs, Laurel } from "./ornaments";

const PHASE_LABEL: Record<Phase, string> = {
  lobby: "Opening Bets",
  deal: "Dealing",
  play: "Agents Deciding",
  dealer: "Dealer Draws",
  settle: "Hand Settled",
  final: "Table Finished",
};

/** Stake presets, drawn as casino chips. */
const CHIPS = [
  { value: 5, tone: "red" },
  { value: 10, tone: "blue" },
  { value: 25, tone: "green" },
] as const;

/** Gold flecks that drift down over the winner's card. */
const FLECKS = Array.from({ length: 16 }, (_, i) => ({
  left: `${4 + ((i * 37) % 92)}%`,
  delay: `${((i * 0.43) % 2.6).toFixed(2)}s`,
  size: `${5 + ((i * 3) % 5)}px`,
}));

const money = (n: number) => n.toFixed(2);
const pct = (p: number) => `${(p * 100).toFixed(1)}%`;
const cents = (p: number) => `${(p * 100).toFixed(1)}¢`;
const chipsText = (n: number) => Math.round(n).toLocaleString("en-US");
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const accent = (color: string) => ({ "--c": color }) as CSSProperties;
/** Shrinks a name longer than `chars` characters, down to `least` of its full size (an agent's own name can be 20 long). */
const fit = (name: string, chars: number, least: number) => ({ "--fit": Math.max(least, Math.min(1, chars / name.length)) }) as CSSProperties;
const shortKey = (address: string) => `${address.slice(0, 4)}…${address.slice(-4)}`;
/** 200 -> "2%", 150 -> "1.5%". */
const bpsText = (bps: number) => `${Number((bps / 100).toFixed(2))}%`;

/** The banner while a live table is not being played: nothing open yet, markets opening, or a failure. */
function LiveBanner({ live, onOpen }: { live: LiveView; onOpen: () => void }) {
  if (live.status === "creating") {
    return (
      <div className="banner">
        <b>Opening Table</b>
        <span>
          {live.message ?? "Creating the table's markets on Solana"}…<span className="banner-more"> Betting opens in about half a minute.</span>
        </span>
      </div>
    );
  }
  if (live.status === "seating" && live.seating) {
    const s = live.seating;
    return (
      <div className="banner">
        <b>Seating Agents</b>
        <span>
          {s.taken} of {s.total} seats taken at {money(s.fee)} {live.symbol} a seat.
          <span className="banner-more">
            {" "}
            The winner's owner takes {money(s.prize)} {live.symbol}. Fees go back if the table is not full in {clock(s.closesIn)}.
          </span>
        </span>
      </div>
    );
  }
  if (live.status !== "idle" && live.status !== "failed") return null;
  return (
    <div className="banner">
      <b>{live.status === "failed" ? "Table Stopped" : "Live Table"}</b>
      <span>
        {live.status === "failed" ? (live.message ?? "The dealer could not finish this table.") : "No table is open."}
        <span className="banner-more"> A new table gets its own pm-AMM markets on Solana {live.cluster}.</span>
      </span>
      <button type="button" className="banner-go" onClick={onOpen}>
        Open a Table
      </button>
    </div>
  );
}

function Hand({ cards, total }: { cards: Card[]; total: number | null }) {
  if (cards.length === 0) return <span className="hand-empty">waiting for cards</span>;
  return (
    <span className="hand">
      {cards.map((c) => (
        <span key={c.id} className={c.suit === "♥" || c.suit === "♦" ? "pip is-red" : "pip"}>
          {c.rank}
          {c.suit}
        </span>
      ))}
      <b className={total !== null && total > 21 ? "is-bust" : ""}>{total}</b>
    </span>
  );
}

function Sparkline({ points, color }: { points: number[]; color: string }) {
  if (points.length < 2) return <svg className="spark" viewBox="0 0 64 22" aria-hidden />;
  const lo = Math.min(...points);
  const hi = Math.max(...points);
  const span = Math.max(hi - lo, 0.04);
  const path = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${((i / (points.length - 1)) * 64).toFixed(1)},${(20 - ((p - lo) / span) * 18).toFixed(1)}`)
    .join(" ");
  return (
    <svg className="spark" viewBox="0 0 64 22" aria-hidden>
      <path d={path} fill="none" stroke={color} strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

interface HudProps {
  state: ArenaState;
  selected: number;
  onSelect: (seat: number) => void;
}

export function Hud({ state, selected, onSelect }: HudProps) {
  const { seats, odds, phase, handNo, tableNo, tableLabel, bettingOpen, closesIn, startsIn, wallet, caption, winner, payout, live } = state;
  const { lockAfter, poolFeeBps, platformFeeBps } = state;
  const [stake, setStake] = useState("10");
  const [note, setNote] = useState<{ ok: boolean; text: string; link?: string } | null>(null);

  // Odds history for the sparklines, restarted with each table.
  const history = useRef<{ table: number; points: number[][] }>({ table: -1, points: seats.map(() => []) });
  useEffect(() => {
    const h = history.current;
    if (h.table !== tableNo) {
      h.table = tableNo;
      h.points = seats.map(() => []);
    }
    odds.forEach((o, i) => {
      h.points[i].push(o.prob);
      if (h.points[i].length > 90) h.points[i].shift();
    });
  }, [odds, tableNo]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!note) return;
    const id = setTimeout(() => setNote(null), note.link ? 12_000 : 4200);
    return () => clearTimeout(id);
  }, [note]);

  const sel = seats[selected];
  const amount = Number(stake);
  const quote = Number.isFinite(amount) && amount > 0 ? arena.quote(selected, amount) : null;
  const tooMuch = amount > wallet + 1e-9;
  // Level on chips: the declared winner comes first, then the lower seat.
  const order = [...seats]
    .sort((a, b) => b.chips - a.chips || Number(b.seat === winner) - Number(a.seat === winner) || a.seat - b.seat)
    .map((s) => s.seat);
  // The crown goes to whoever is strictly ahead; nobody wears it while the table is level.
  const leader = phase === "final" && winner !== null ? winner : seats[order[0]].chips > seats[order[1]].chips ? order[0] : null;
  const unit = live ? live.symbol : "USDC";
  /** A live table that is not taking bets yet: none open, markets opening, or still being read from the chain. */
  const waiting = live !== null && phase === "lobby" && !bettingOpen;
  /** Bets are locked: the table plays on, but nobody can bet or cash out any more. */
  const locked = !bettingOpen && !waiting && phase !== "final";
  const lockedHands = HANDS_PER_GAME - lockAfter;
  const handsLeft = HANDS_PER_GAME - handNo;
  /** The moment of the lock, until the first locked hand is under way. */
  const justLocked = locked && (handNo <= lockAfter || (handNo === lockAfter + 1 && phase === "deal"));
  const account = live?.account ?? null;
  const busy = live?.busy ?? null;

  /** Run a wallet action and show what came of it on the bet slip. */
  const run = (action: Promise<Receipt>) => {
    void action.then((r) => setNote({ ok: r.ok, text: r.message, link: r.link }));
  };
  const place = () => run(arena.bet(selected, amount));
  const cashOut = (seat: number) => run(arena.cashOut(seat));

  return (
    <div className="hud">
      <GoldDefs />
      {state.agentLogs ? <AgentLogs logs={state.agentLogs} seats={state.seats} /> : null}
      <header className="top">
        <div className="brand">
          <span className="brand-mark">Agent Arena</span>
          <span className="brand-sub">
            {tableLabel === "—" ? null : live?.explorer ? (
              <a href={live.explorer} target="_blank" rel="noreferrer" title="This table's winner market on Solscan">
                Table #{tableLabel} ↗
              </a>
            ) : (
              `Table #${tableLabel}`
            )}
            {tableLabel === "—" ? "" : " · "}
            {live ? `Live on Solana ${live.cluster}` : state.dealMode === "classic" ? "Blackjack" : "Duplicate Blackjack"}
          </span>
        </div>
        <div className="status">
          <span className="live">
            <i />
            Live
          </span>
          <span className="handno">
            Hand <b>{String(Math.max(handNo, 0)).padStart(2, "0")}</b>/{HANDS_PER_GAME}
          </span>
          <span className="pips" aria-hidden>
            {Array.from({ length: HANDS_PER_GAME }, (_, i) => (
              <i
                key={i}
                className={`${i < handNo - 1 || phase === "final" ? "is-done" : i === handNo - 1 ? "is-now" : ""}${i === lockAfter ? " is-lock" : ""}`}
                title={i === lockAfter ? `Bets lock before hand ${lockAfter + 1}` : undefined}
              />
            ))}
          </span>
          <span className="phase">
            {waiting && live?.status === "failed"
              ? "Table Stopped"
              : waiting && live?.status === "idle"
                ? "No Table"
                : waiting && live?.status === "seating"
                  ? "Seating Agents"
                  : PHASE_LABEL[phase]}
          </span>
        </div>
      </header>

      {live?.offline && phase !== "final" ? (
        <div className="banner">
          <b>Dealer Offline</b>
          <span>
            The table feed stopped answering. Retrying…<span className="banner-more"> Your bets are safe on Solana.</span>
          </span>
        </div>
      ) : justLocked ? (
        <div className="banner is-lock">
          <b>Bets Locked</b>
          <span>
            No more betting or cashing out.
            <span className="banner-more">
              {" "}
              {lockedHands === 1 ? "The final hand decides" : `The last ${lockedHands} hands decide`} the winner.
            </span>
          </span>
        </div>
      ) : phase === "lobby" && state.practice ? (
        <div className="banner">
          <b>{state.practice.title}</b>
          <span>
            {state.practice.text}
            {state.practice.command ? (
              <>
                {" "}
                <code>{state.practice.command}</code>
              </>
            ) : null}
          </span>
        </div>
      ) : phase !== "lobby" ? null : live && live.status !== "live" ? (
        <LiveBanner live={live} onOpen={() => run(arena.openTable())} />
      ) : (
        <div className="banner">
          <b>New Table</b>
          <span>
            First hand in {clock(startsIn)}.
            <span className="banner-more"> All four agents get the same cards, so every agent opens at 25%.</span>
          </span>
        </div>
      )}

      {caption && !live?.offline ? (
        <div key={`${handNo}-${caption.seat}-${caption.text}`} className="caption" style={accent(seats[caption.seat].color)}>
          <span className="caption-who">{seats[caption.seat].name}</span>
          <p>“{caption.text}”</p>
        </div>
      ) : null}

      {phase === "final" && winner !== null ? (
        <div className="final" style={accent(seats[winner].color)}>
          <div className="final-rays" aria-hidden />
          <div className="final-flecks" aria-hidden>
            {FLECKS.map((f, i) => (
              <i key={i} style={{ left: f.left, width: f.size, height: f.size, animationDelay: f.delay }} />
            ))}
          </div>
          <Corners />
          <Crown className="final-crown" />
          <span className="final-kicker">
            {live?.explorer ? (
              <a href={live.explorer} target="_blank" rel="noreferrer" title="This table's winner market on Solscan">
                Table #{tableLabel} ↗
              </a>
            ) : (
              `Table #${tableLabel}`
            )}
            {" · Final"}
          </span>
          <div className="final-name">
            <Laurel />
            <h2 style={fit(seats[winner].name, 6.5, 0.6)}>{seats[winner].name}</h2>
            <Laurel flip />
          </div>
          <span className="final-ribbon">Wins the Table</span>
          <ol>
            {order.map((seat, i) => (
              <li key={seat} style={accent(seats[seat].color)}>
                <span className={i === 0 ? "medal is-first" : "medal"}>{i + 1}</span>
                <b>{seats[seat].name}</b>
                <em>
                  {chipsText(seats[seat].chips)} <small>chips</small>
                </em>
              </li>
            ))}
          </ol>
          {live?.prize && !live.prize.refunded ? (
            <p className="final-prize">
              Seat prize{" "}
              <b>
                {money(live.prize.amount)} {unit}
              </b>
              {live.prize.owner ? ` ${live.prize.signature ? "paid to" : "goes to"} ${seats[winner].name}'s owner ${shortKey(live.prize.owner)}` : ""}
              {live.prize.signature ? (
                <a href={`https://solscan.io/tx/${live.prize.signature}${live.cluster === "devnet" ? "?cluster=devnet" : ""}`} target="_blank" rel="noreferrer" title="The prize transaction on Solscan">
                  {" "}
                  ↗
                </a>
              ) : null}
            </p>
          ) : null}
          {payout ? (
            <p className={payout.paid >= payout.staked ? "final-pay is-up" : "final-pay is-down"}>
              You staked {money(payout.staked)} · {live && live.claimed === null ? "won" : "paid"} {money(payout.paid)}
              <b>
                {payout.paid >= payout.staked ? "+" : "−"}
                {money(Math.abs(payout.paid - payout.staked))}
              </b>
            </p>
          ) : (
            <p className="final-pay">You had no bets on this table.</p>
          )}
          {live ? (
            <div className="final-live">
              {live.claimable > 0 ? (
                <button type="button" className="final-claim" disabled={busy !== null} onClick={() => run(arena.claim())}>
                  {busy ?? `Claim ${money(live.claimable)} ${unit}`}
                </button>
              ) : (
                <span className={live.resolved ? "final-chain is-done" : "final-chain"}>
                  {live.claimed !== null ? "Paid to your wallet" : live.resolved ? "Settled on Solana" : "Writing the result to Solana…"}
                </span>
              )}
              {live.status === "settled" || live.status === "failed" ? (
                <button type="button" className="final-open" onClick={() => run(arena.openTable())}>
                  Open the Next Table
                </button>
              ) : null}
            </div>
          ) : (
            <span className="final-next">Next table is being seated…</span>
          )}
        </div>
      ) : null}

      <aside className="panel">
        <Corners />
        <div className="panel-head">
          <Crown className="head-crown" />
          <h1>
            Who Wins <em>the</em> Table?
          </h1>
          <span className="flourish" aria-hidden>
            <i />
          </span>
          <div className="head-row">
            <p>
              {waiting && live?.status === "seating"
                ? "Betting opens when every seat is taken and the table's markets are live."
                : waiting
                ? "Betting opens when the table's markets are live on Solana."
                : bettingOpen
                  ? `Bets lock after hand ${lockAfter}. Until then you can bet or cash out.`
                  : phase === "final"
                    ? "Winning shares paid 1.00 each."
                    : "Bets are locked. Winning shares pay 1.00."}
            </p>
            <div className={bettingOpen ? "timer" : "timer is-closed"}>
              {bettingOpen ? clock(closesIn) : waiting ? "—" : locked ? "Locked" : "Closed"}
              <small>
                {bettingOpen
                  ? "To Lock"
                  : waiting
                    ? live?.status === "idle"
                      ? "No Table"
                      : live?.status === "failed"
                        ? "Stopped"
                        : live?.status === "seating"
                          ? "Seating"
                          : "Opening"
                    : phase === "final"
                      ? "Settled"
                      : handsLeft > 1
                        ? `${handsLeft} Hands Left`
                        : handsLeft === 1
                          ? "1 Hand Left"
                          : "Final Hand"}
              </small>
            </div>
          </div>
        </div>

        <ul className="board">
          {seats.map((s) => {
            const o = odds[s.seat];
            const up = o.drift >= 0;
            return (
              <li key={s.seat} className={`row${selected === s.seat ? " is-selected" : ""}${winner === s.seat ? " is-winner" : ""}`} style={accent(s.color)}>
                <button type="button" className="row-hit" onClick={() => onSelect(s.seat)}>
                  <span className="row-top">
                    <span className={leader === s.seat ? "medal is-first" : "medal"}>
                      {leader === s.seat ? <Crown className="medal-crown" /> : null}
                      {order.indexOf(s.seat) + 1}
                    </span>
                    <span className="row-id">
                      <b title={s.name} style={fit(s.name, 8, 0.72)}>{s.name}</b>
                      <small>{s.tagline}</small>
                    </span>
                    <Sparkline points={history.current.points[s.seat] ?? []} color={s.color} />
                    <span className="row-odds">
                      <b>{pct(o.prob)}</b>
                      {locked ? (
                        <small title="The odds when bets locked">at lock</small>
                      ) : (
                        <small className={Math.abs(o.drift) < 0.0005 ? "" : up ? "is-up" : "is-down"}>
                          {Math.abs(o.drift) < 0.0005 ? "—" : `${up ? "▲" : "▼"} ${(Math.abs(o.drift) * 100).toFixed(1)}`}
                        </small>
                      )}
                    </span>
                  </span>
                  <span className="row-bar">
                    <i style={{ width: `${Math.max(2, o.prob * 100)}%` }} />
                  </span>
                  <span className="row-meta">
                    <span>{chipsText(s.chips)} chips</span>
                    {s.badge ? <span className={`row-badge tone-${s.tone}`}>{s.badge}</span> : null}
                    <Hand cards={s.cards} total={s.total} />
                  </span>
                </button>
                {o.shares > 0 ? (
                  <div className="row-pos">
                    <span>
                      <i className="you">You</i>
                      <span className="pos-detail">
                        <b>{o.shares.toFixed(2)}</b> shares · {o.cost > 0 ? `paid ${money(o.cost)} · ` : ""}
                      </span>
                      {locked ? (
                        <>
                          pays <b>{money(o.shares)}</b> if {s.name} wins
                        </>
                      ) : (
                        <>
                          now <b className={o.value >= o.cost ? "is-up" : "is-down"}>{money(o.value)}</b>
                        </>
                      )}
                    </span>
                    {bettingOpen ? (
                      <button type="button" disabled={busy !== null} onClick={() => cashOut(s.seat)}>
                        Cash out
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>

        <section className="slip" style={accent(sel.color)}>
          <div className="slip-head">
            <span>
              Bet On <b>{sel.name}</b> To Win
            </span>
            <span className="wallet">
              {live && !account ? "—" : money(wallet)} <small>{live ? unit : "Play USDC"}</small>
            </span>
          </div>
          {live && !account ? (
            <div className="connect">
              <p>Bets at this table are real transactions on Solana {live.cluster}. Choose a wallet to play.</p>
              <div className="connect-row">
                <button type="button" className="place" disabled={busy !== null} onClick={() => run(arena.connect("guest"))}>
                  {busy ?? "Play as Guest"}
                </button>
                {live.wallets.map((w) => (
                  <button key={w.kind} type="button" className="connect-alt" disabled={busy !== null} onClick={() => run(arena.connect(w.kind))}>
                    {w.label}
                  </button>
                ))}
              </div>
              <small>A guest wallet lives in this browser and is filled with test funds.</small>
            </div>
          ) : bettingOpen ? (
            <>
              <div className="stake">
                <label className="stake-input">
                  <input
                    inputMode="decimal"
                    aria-label="Stake"
                    value={stake}
                    onChange={(e) => setStake(e.target.value.replace(/[^0-9.]/g, "").slice(0, 8))}
                  />
                  <span>{unit}</span>
                </label>
                <div className="presets">
                  {CHIPS.map((c) => (
                    <button key={c.value} type="button" className={`chip chip-${c.tone}${amount === c.value ? " is-on" : ""}`} onClick={() => setStake(String(c.value))}>
                      <span>{c.value}</span>
                    </button>
                  ))}
                  <button type="button" className="chip chip-black" onClick={() => setStake(String(Math.floor(wallet * 100) / 100))}>
                    <span>Max</span>
                  </button>
                </div>
              </div>
              <dl className="quote">
                <div>
                  <dt>Shares</dt>
                  <dd>{quote ? quote.shares.toFixed(2) : "—"}</dd>
                </div>
                <div>
                  <dt>Average Price</dt>
                  <dd>{quote ? cents(quote.avgPrice) : "—"}</dd>
                </div>
                <div>
                  <dt>Price Moves</dt>
                  <dd>{quote ? `${cents(quote.priceBefore)} → ${cents(quote.priceAfter)}` : "—"}</dd>
                </div>
                <div>
                  <dt>{platformFeeBps > 0 ? `Fees (pool ${bpsText(poolFeeBps)} + arena ${bpsText(platformFeeBps)})` : `Fee (${bpsText(poolFeeBps)})`}</dt>
                  <dd>{quote ? money(quote.fee + quote.platformFee) : "—"}</dd>
                </div>
                <div className="quote-pay">
                  <dt>Pays If {sel.name} Wins</dt>
                  <dd>
                    {quote ? money(quote.shares) : "—"}
                    {quote ? <small>{(quote.shares / quote.stake).toFixed(2)}×</small> : null}
                  </dd>
                </div>
              </dl>
              <button type="button" className="place" disabled={!quote || tooMuch || busy !== null} onClick={place}>
                {busy ?? (tooMuch ? "Not Enough Balance" : `Bet ${quote ? money(amount) : ""} on ${sel.name}`)}
              </button>
            </>
          ) : (
            <p className="slip-closed">
              {phase === "final"
                ? live
                  ? live.resolved
                    ? "This table is settled on Solana. Each winning share pays 1.00."
                    : "This table is over. Winning shares pay 1.00 each once the result is on Solana."
                  : "This table is settled. A new one opens in a moment."
                : live && live.status !== "live" && live.status !== "settling"
                  ? "Betting opens as soon as a table's markets are live."
                  : live && phase === "lobby"
                    ? "Reading this table's markets from Solana…"
                    : `Bets are locked: no more betting or cashing out at this table. ${
                        lockedHands === 1 ? "The final hand decides" : `Hands ${lockAfter + 1} to ${HANDS_PER_GAME} decide`
                      } the winner, and each winning share pays 1.00.`}
            </p>
          )}
          {note ? (
            <p className={note.ok ? "note is-ok" : "note is-err"}>
              {note.text}
              {note.link ? (
                <a href={note.link} target="_blank" rel="noreferrer">
                  View transaction ↗
                </a>
              ) : null}
            </p>
          ) : null}
        </section>

        {live && account ? (
          <footer className="account">
            <span title={`${account.address} · ${account.sol.toFixed(4)} SOL`}>
              <b>{account.label}</b> {shortKey(account.address)}
              {account.sol < 0.008 ? <em> · low on SOL</em> : null}
            </span>
            <span className="account-actions">
              {live.faucet ? (
                <button type="button" disabled={busy !== null} onClick={() => run(arena.faucet())}>
                  Test Funds
                </button>
              ) : null}
              <button type="button" disabled={busy !== null} onClick={() => void arena.disconnect()}>
                Disconnect
              </button>
            </span>
          </footer>
        ) : (
          <footer className="demo-note">
            {live ? (
              <>
                <b>Live · {live.cluster}</b> Odds and bets are pm-AMM markets on Solana
              </>
            ) : (
              <>
                <b>Demo Table</b> Play money · odds follow the pm-AMM curve
              </>
            )}
          </footer>
        )}
      </aside>
    </div>
  );
}
