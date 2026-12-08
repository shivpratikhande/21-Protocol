import type { CSSProperties } from "react";
import type { ArenaState } from "../game/store";
import { pinRef } from "../scene/pins";
import { Crown } from "./ornaments";

interface PinsProps {
  state: ArenaState;
  selected: number;
  onSelect: (seat: number) => void;
}

/** Name plates, hand totals and the dealer's count, each pinned to its spot in the scene. */
export function Pins({ state, selected, onSelect }: PinsProps) {
  const { seats, dealer, phase, winner } = state;
  const ranked = [...seats].sort((a, b) => b.chips - a.chips || a.seat - b.seat);
  // Whoever is strictly ahead wears the crown.
  const leader = phase === "final" && winner !== null ? winner : ranked[0].chips > ranked[1].chips ? ranked[0].seat : null;
  return (
    <div className="pins">
      {seats.map((s) => (
        <div key={s.seat} ref={pinRef(`plate-${s.seat}`)} className="pin plate-wrap" style={{ "--c": s.color } as CSSProperties}>
          {s.player ? <div className={s.player.agent ? "seat-tag is-agent" : "seat-tag"}>{s.player.label}</div> : null}
          <button type="button" className={`plate${selected === s.seat ? " is-selected" : ""}${leader === s.seat ? " is-leader" : ""}`} onClick={() => onSelect(s.seat)}>
            {leader === s.seat ? <Crown className="plate-crown" /> : null}
            <span className="plate-name">{s.name}</span>
            <span className="plate-chips">{Math.round(s.chips).toLocaleString("en-US")}</span>
          </button>
          {s.badge ? (
            <div key={s.badge} className={`badge tone-${s.tone}`}>
              {s.badge}
            </div>
          ) : null}
        </div>
      ))}
      {seats.map((s) => (
        <div key={s.seat} ref={pinRef(`total-${s.seat}`)} className="pin" style={{ "--c": s.color } as CSSProperties}>
          {s.total !== null && s.cards.length > 0 ? (
            <div className={`total${s.total > 21 ? " is-bust" : s.total === 21 ? " is-21" : ""}`}>{s.total}</div>
          ) : null}
        </div>
      ))}
      <div ref={pinRef("dealer")} className="pin">
        {dealer.cards.length > 0 ? (
          <div className="dealer-tag">
            <span>Dealer</span>
            <b>{dealer.total ?? ""}</b>
          </div>
        ) : null}
      </div>
    </div>
  );
}
