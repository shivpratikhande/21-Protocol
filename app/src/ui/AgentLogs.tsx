import { type CSSProperties, useEffect, useRef } from "react";
import type { AgentLog, SeatView } from "../game/store";

const STATUS: Record<AgentLog["status"], string> = {
  thinking: "thinking…",
  waiting: "waiting",
  house: "house bot",
  away: "away",
};

/** Practice table: one box per seat with its bets, moves and reasons (as the felt shows them) and its chat. */
export function AgentLogs({ logs, seats }: { logs: AgentLog[]; seats: SeatView[] }) {
  return (
    <aside className="agent-logs" aria-label="Agent logs">
      {logs.map((l) => (
        <LogBox key={l.seat} log={l} seat={seats[l.seat]} />
      ))}
    </aside>
  );
}

function LogBox({ log, seat }: { log: AgentLog; seat: SeatView }) {
  const body = useRef<HTMLOListElement>(null);
  const last = log.lines[log.lines.length - 1]?.id;
  // Follow the newest line, unless the viewer scrolled up to read.
  useEffect(() => {
    const el = body.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 60) el.scrollTop = el.scrollHeight;
  }, [last]);
  return (
    <section className={`agent-log is-${log.status}`} style={{ "--c": seat.color } as CSSProperties}>
      <header>
        <b title={seat.name}>{seat.name}</b>
        <span className="agent-log-status">
          {log.status === "thinking" ? <i aria-hidden /> : null}
          {STATUS[log.status]}
        </span>
        <span className="agent-log-chips">{Math.round(seat.chips).toLocaleString("en-US")}</span>
      </header>
      <ol ref={body}>
        {log.lines.length === 0 ? <li className="kind-note">{log.status === "house" ? "Played by the house strategy." : "Nothing yet."}</li> : null}
        {log.lines.map((x) => (
          <li key={x.id} className={`kind-${x.kind}`}>
            {x.text}
          </li>
        ))}
      </ol>
    </section>
  );
}
