/** Gilded ornaments shared by the odds board, the name plates and the winner's card. */

/** Gradients the ornaments fill with. Rendered once, near the top of the HUD. */
export function GoldDefs() {
  return (
    <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden focusable="false">
      <defs>
        <linearGradient id="aa-gold" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff3c4" />
          <stop offset="0.32" stopColor="#f6d57a" />
          <stop offset="0.58" stopColor="#e0a93c" />
          <stop offset="0.82" stopColor="#a87a22" />
          <stop offset="1" stopColor="#e9c46a" />
        </linearGradient>
        <linearGradient id="aa-gold-deep" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#c9952f" />
          <stop offset="1" stopColor="#7a5716" />
        </linearGradient>
      </defs>
    </svg>
  );
}

export function Crown({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 64 46" aria-hidden focusable="false">
      <path
        d="M8 34 L3 13 L19 23 L32 5 L45 23 L61 13 L56 34 Z"
        fill="url(#aa-gold)"
        stroke="#6f4f12"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <path d="M12 30 L9 19 L20 27 L32 12 L44 27 L55 19 L52 30 Z" fill="#fff6d2" opacity="0.28" />
      <rect x="7" y="34" width="50" height="8" rx="2" fill="url(#aa-gold)" stroke="#6f4f12" strokeWidth="1.2" />
      <rect x="7" y="36.2" width="50" height="1.2" fill="#fff6d2" opacity="0.5" />
      <circle cx="3" cy="11" r="3" fill="url(#aa-gold)" stroke="#6f4f12" strokeWidth="1" />
      <circle cx="32" cy="4" r="3.6" fill="url(#aa-gold)" stroke="#6f4f12" strokeWidth="1" />
      <circle cx="61" cy="11" r="3" fill="url(#aa-gold)" stroke="#6f4f12" strokeWidth="1" />
      <circle cx="32" cy="38" r="2.4" fill="#c1272d" stroke="#5e0d17" strokeWidth="0.8" />
      <circle cx="19" cy="38" r="1.8" fill="#2f6fb3" stroke="#143456" strokeWidth="0.7" />
      <circle cx="45" cy="38" r="1.8" fill="#2f8f5b" stroke="#12402a" strokeWidth="0.7" />
    </svg>
  );
}

/** One laurel branch, curving up and outward. `flip` mirrors it for the other side. */
export function Laurel({ flip }: { flip?: boolean }) {
  const p0 = [34, 80];
  const p1 = [-6, 54];
  const p2 = [14, 6];
  const leaves: { x: number; y: number; a: number }[] = [];
  for (let i = 0; i < 7; i++) {
    const t = 0.1 + (i / 6) * 0.86;
    const x = (1 - t) * (1 - t) * p0[0] + 2 * (1 - t) * t * p1[0] + t * t * p2[0];
    const y = (1 - t) * (1 - t) * p0[1] + 2 * (1 - t) * t * p1[1] + t * t * p2[1];
    const dx = 2 * (1 - t) * (p1[0] - p0[0]) + 2 * t * (p2[0] - p1[0]);
    const dy = 2 * (1 - t) * (p1[1] - p0[1]) + 2 * t * (p2[1] - p1[1]);
    const tangent = (Math.atan2(dy, dx) * 180) / Math.PI + 90;
    leaves.push({ x, y, a: tangent - 38 }, { x, y, a: tangent + 38 });
  }
  return (
    <svg className={flip ? "laurel is-flipped" : "laurel"} viewBox="0 0 44 84" aria-hidden focusable="false">
      <path d={`M${p0[0]} ${p0[1]} Q${p1[0]} ${p1[1]} ${p2[0]} ${p2[1]}`} fill="none" stroke="url(#aa-gold-deep)" strokeWidth="1.4" strokeLinecap="round" />
      {leaves.map((l, i) => (
        <ellipse key={i} cx={l.x} cy={l.y - 6.5} rx="3.1" ry="7.4" fill="url(#aa-gold)" transform={`rotate(${l.a.toFixed(1)} ${l.x.toFixed(1)} ${l.y.toFixed(1)})`} />
      ))}
    </svg>
  );
}

/** Filigree for the four corners of a gilded frame. */
export function Corners() {
  return (
    <>
      {(["tl", "tr", "bl", "br"] as const).map((at) => (
        <svg key={at} className={`corner corner-${at}`} viewBox="0 0 30 30" aria-hidden focusable="false">
          <path d="M1 30 V9 Q1 1 9 1 H30" fill="none" stroke="url(#aa-gold)" strokeWidth="1.4" />
          <path d="M5.5 30 V12 Q5.5 5.5 12 5.5 H30" fill="none" stroke="url(#aa-gold)" strokeWidth="0.8" opacity="0.6" />
          <path d="M12 8.2 L15.8 12 L12 15.8 L8.2 12 Z" fill="url(#aa-gold)" />
          <circle cx="12" cy="21" r="1.1" fill="url(#aa-gold)" />
          <circle cx="21" cy="12" r="1.1" fill="url(#aa-gold)" />
        </svg>
      ))}
    </>
  );
}
