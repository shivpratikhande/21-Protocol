/** Every texture in the scene is drawn at runtime on a 2D canvas: no image assets to ship. */
import * as THREE from "three";
import type { Card, Suit } from "../game/blackjack";

const SERIF = '"Playfair Display", Georgia, "Times New Roman", serif';
const DISPLAY = 'Oswald, "Arial Narrow", sans-serif';
const SCRIPT = "Yellowtail, cursive";

const cache = new Map<string, THREE.CanvasTexture>();

/** `data` marks height maps and other non-colour textures. */
function make(key: string, w: number, h: number, draw: (ctx: CanvasRenderingContext2D) => void, data = false): THREE.CanvasTexture {
  const hit = cache.get(key);
  if (hit) return hit;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  draw(canvas.getContext("2d")!);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = data ? THREE.NoColorSpace : THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  cache.set(key, tex);
  return tex;
}

/** Deterministic noise, so the room looks the same on every load. */
function seeded(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function speckle(ctx: CanvasRenderingContext2D, w: number, h: number, count: number, alpha: number, rnd: () => number, size = 2) {
  for (let i = 0; i < count; i++) {
    ctx.fillStyle = `rgba(${rnd() < 0.5 ? "0,0,0" : "255,255,255"},${rnd() * alpha})`;
    ctx.fillRect(rnd() * w, rnd() * h, size, size);
  }
}

// --- suits, drawn as shapes so they look the same on every machine ---------------

const SUIT_RED = "#ad1128";
const SUIT_BLACK = "#17161b";
const isRed = (s: Suit) => s === "♥" || s === "♦";

/** Fill a suit centred on (cx, cy), `size` pixels tall. */
function drawSuit(ctx: CanvasRenderingContext2D, suit: Suit, cx: number, cy: number, size: number, upsideDown = false) {
  ctx.save();
  ctx.translate(cx, cy);
  if (upsideDown) ctx.rotate(Math.PI);
  ctx.scale(size, size);
  const blob = (x: number, y: number, r: number) => {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  };
  const stem = (top: number) => {
    ctx.beginPath();
    ctx.moveTo(0, top);
    ctx.bezierCurveTo(0.03, 0.3, 0.1, 0.44, 0.21, 0.5);
    ctx.lineTo(-0.21, 0.5);
    ctx.bezierCurveTo(-0.1, 0.44, -0.03, 0.3, 0, top);
    ctx.fill();
  };
  switch (suit) {
    case "♥":
      ctx.beginPath();
      ctx.moveTo(0, 0.48);
      ctx.bezierCurveTo(-0.62, 0.02, -0.56, -0.48, -0.25, -0.48);
      ctx.bezierCurveTo(-0.1, -0.48, 0, -0.36, 0, -0.24);
      ctx.bezierCurveTo(0, -0.36, 0.1, -0.48, 0.25, -0.48);
      ctx.bezierCurveTo(0.56, -0.48, 0.62, 0.02, 0, 0.48);
      ctx.fill();
      break;
    case "♦":
      ctx.beginPath();
      ctx.moveTo(0, -0.5);
      ctx.quadraticCurveTo(0.14, -0.16, 0.4, 0);
      ctx.quadraticCurveTo(0.14, 0.16, 0, 0.5);
      ctx.quadraticCurveTo(-0.14, 0.16, -0.4, 0);
      ctx.quadraticCurveTo(-0.14, -0.16, 0, -0.5);
      ctx.fill();
      break;
    case "♠":
      ctx.beginPath();
      ctx.moveTo(0, -0.5);
      ctx.bezierCurveTo(0.12, -0.28, 0.5, -0.06, 0.5, 0.17);
      ctx.bezierCurveTo(0.5, 0.42, 0.16, 0.44, 0, 0.2);
      ctx.bezierCurveTo(-0.16, 0.44, -0.5, 0.42, -0.5, 0.17);
      ctx.bezierCurveTo(-0.5, -0.06, -0.12, -0.28, 0, -0.5);
      ctx.fill();
      stem(0.05);
      break;
    default:
      blob(0, -0.26, 0.21);
      blob(-0.25, 0.09, 0.21);
      blob(0.25, 0.09, 0.21);
      blob(0, 0, 0.13);
      stem(0);
  }
  ctx.restore();
}

// --- cards -----------------------------------------------------------------------

const CW = 512;
const CH = 716;

/** Ivory stock with a linen finish. */
function cardStock(ctx: CanvasRenderingContext2D, rnd: () => number) {
  const g = ctx.createLinearGradient(0, 0, CW, CH);
  g.addColorStop(0, "#fdf9ee");
  g.addColorStop(1, "#efe6d1");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, CW, CH);
  ctx.fillStyle = "rgba(110,90,50,0.045)";
  for (let x = 0; x < CW; x += 4) ctx.fillRect(x, 0, 1, CH);
  for (let y = 0; y < CH; y += 4) ctx.fillRect(0, y, CW, 1);
  speckle(ctx, CW, CH, 2600, 0.05, rnd);
}

/** Standard pip positions: [column (-1 left, 0 centre, 1 right), row 0..1]. */
const PIPS: Record<string, [number, number][]> = {
  "2": [[0, 0], [0, 1]],
  "3": [[0, 0], [0, 0.5], [0, 1]],
  "4": [[-1, 0], [1, 0], [-1, 1], [1, 1]],
  "5": [[-1, 0], [1, 0], [0, 0.5], [-1, 1], [1, 1]],
  "6": [[-1, 0], [1, 0], [-1, 0.5], [1, 0.5], [-1, 1], [1, 1]],
  "7": [[-1, 0], [1, 0], [0, 0.25], [-1, 0.5], [1, 0.5], [-1, 1], [1, 1]],
  "8": [[-1, 0], [1, 0], [0, 0.25], [-1, 0.5], [1, 0.5], [0, 0.75], [-1, 1], [1, 1]],
  "9": [[-1, 0], [1, 0], [-1, 0.333], [1, 0.333], [0, 0.5], [-1, 0.667], [1, 0.667], [-1, 1], [1, 1]],
  "10": [[-1, 0], [1, 0], [0, 0.167], [-1, 0.333], [1, 0.333], [-1, 0.667], [1, 0.667], [0, 0.833], [-1, 1], [1, 1]],
};

const GOLD_INK = "#b08a3a";
const GILT = "#dcb65e";

function crown(ctx: CanvasRenderingContext2D, rank: string, cx: number, cy: number, w: number) {
  ctx.save();
  ctx.translate(cx, cy);
  const h = w * 0.5;
  const metal = ctx.createLinearGradient(0, -h * 0.7, 0, h * 0.7);
  metal.addColorStop(0, "#fbe9a6");
  metal.addColorStop(0.5, "#e2b54c");
  metal.addColorStop(1, "#a87a22");
  ctx.fillStyle = metal;
  ctx.strokeStyle = "#5e430f";
  ctx.lineWidth = 2.5;
  ctx.lineJoin = "round";
  ctx.beginPath();
  if (rank === "K") {
    ctx.moveTo(-w / 2, h * 0.3);
    ctx.lineTo(-w / 2, -h * 0.35);
    ctx.lineTo(-w / 4, h * 0.0);
    ctx.lineTo(0, -h * 0.6);
    ctx.lineTo(w / 4, h * 0.0);
    ctx.lineTo(w / 2, -h * 0.35);
    ctx.lineTo(w / 2, h * 0.3);
  } else if (rank === "Q") {
    ctx.moveTo(-w / 2, h * 0.3);
    ctx.lineTo(-w / 2, -h * 0.1);
    ctx.quadraticCurveTo(-w / 4, -h * 0.75, 0, -h * 0.1);
    ctx.quadraticCurveTo(w / 4, -h * 0.75, w / 2, -h * 0.1);
    ctx.lineTo(w / 2, h * 0.3);
  } else {
    ctx.moveTo(-w / 2, h * 0.3);
    ctx.lineTo(-w / 2, h * 0.0);
    ctx.lineTo(0, -h * 0.4);
    ctx.lineTo(w / 2, h * 0.0);
    ctx.lineTo(w / 2, h * 0.3);
  }
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  const tips: [number, number][] =
    rank === "K" ? [[-w / 2, -h * 0.35], [0, -h * 0.6], [w / 2, -h * 0.35]] : rank === "Q" ? [[-w / 4, -h * 0.44], [w / 4, -h * 0.44]] : [[0, -h * 0.4]];
  for (const [x, y] of tips) {
    ctx.beginPath();
    ctx.arc(x, y - 6, w * 0.065, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  // Jewelled band.
  ctx.beginPath();
  ctx.rect(-w / 2 - 3, h * 0.3, w + 6, h * 0.3);
  ctx.fill();
  ctx.stroke();
  const gems = ["#2f6fb3", "#c1272d", "#2f8f5b"];
  gems.forEach((gem, i) => {
    ctx.fillStyle = gem;
    ctx.beginPath();
    ctx.arc((i - 1) * w * 0.3, h * 0.45, w * 0.055, 0, Math.PI * 2);
    ctx.fill();
  });
  ctx.restore();
}

/** Court cards: a gilt-framed, two-way panel in the suit's colour, with crown, letter and a suit medallion. */
function courtPanel(ctx: CanvasRenderingContext2D, card: Card, ink: string) {
  const x = 150;
  const y = 92;
  const w = 212;
  const h = 532;
  const field = ctx.createLinearGradient(0, y, 0, y + h);
  const [edge, mid] = isRed(card.suit) ? ["#a31c2e", "#6d0e1c"] : ["#2b3854", "#141a2a"];
  field.addColorStop(0, edge);
  field.addColorStop(0.5, mid);
  field.addColorStop(1, edge);
  roundRect(ctx, x, y, w, h, 12);
  ctx.fillStyle = field;
  ctx.fill();
  // Gold lattice over the field.
  ctx.save();
  roundRect(ctx, x, y, w, h, 12);
  ctx.clip();
  ctx.strokeStyle = "rgba(236,204,128,0.26)";
  ctx.lineWidth = 1.5;
  for (let i = -h; i < w + h; i += 22) {
    ctx.beginPath();
    ctx.moveTo(x + i, y);
    ctx.lineTo(x + i + h, y + h);
    ctx.moveTo(x + i + h, y);
    ctx.lineTo(x + i, y + h);
    ctx.stroke();
  }
  ctx.restore();
  ctx.lineWidth = 5;
  ctx.strokeStyle = GILT;
  roundRect(ctx, x, y, w, h, 12);
  ctx.stroke();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = "#f6e3a6";
  roundRect(ctx, x + 10, y + 10, w - 20, h - 20, 6);
  ctx.stroke();

  const half = () => {
    crown(ctx, card.rank, CW / 2, 158, 112);
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.font = `800 128px ${SERIF}`;
    ctx.lineJoin = "round";
    ctx.lineWidth = 7;
    ctx.strokeStyle = "rgba(20,10,4,0.55)";
    ctx.strokeText(card.rank, CW / 2, 302);
    ctx.fillStyle = "#fbf1d6";
    ctx.fillText(card.rank, CW / 2, 302);
  };
  half();
  ctx.save();
  ctx.translate(CW, CH);
  ctx.rotate(Math.PI);
  half();
  ctx.restore();

  // Centre band and suit medallion.
  ctx.fillStyle = GILT;
  ctx.fillRect(x + 12, CH / 2 - 2, w - 24, 4);
  ctx.beginPath();
  ctx.arc(CW / 2, CH / 2, 42, 0, Math.PI * 2);
  ctx.fillStyle = "#fbf5e4";
  ctx.fill();
  ctx.lineWidth = 5;
  ctx.strokeStyle = GILT;
  ctx.stroke();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = GOLD_INK;
  ctx.beginPath();
  ctx.arc(CW / 2, CH / 2, 34, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = ink;
  drawSuit(ctx, card.suit, CW / 2, CH / 2, 46);
}

export function cardFace(card: Card): THREE.CanvasTexture {
  return make(`face-${card.rank}${card.suit}`, CW, CH, (ctx) => {
    const rnd = seeded(card.rank.charCodeAt(0) * 31 + card.suit.charCodeAt(0));
    cardStock(ctx, rnd);
    const ink = isRed(card.suit) ? SUIT_RED : SUIT_BLACK;

    // Jumbo index, top-left and (turned) bottom-right. Kept in the left edge so it
    // stays readable when cards overlap on the rack.
    const index = () => {
      ctx.fillStyle = ink;
      ctx.textAlign = "center";
      ctx.textBaseline = "alphabetic";
      ctx.font = `800 ${card.rank === "10" ? 110 : 136}px ${SERIF}`;
      ctx.fillText(card.rank, 80, 140);
      drawSuit(ctx, card.suit, 80, 210, 86);
    };
    index();
    ctx.save();
    ctx.translate(CW, CH);
    ctx.rotate(Math.PI);
    index();
    ctx.restore();

    ctx.fillStyle = ink;
    if (card.rank === "A") {
      drawSuit(ctx, card.suit, CW / 2, CH / 2, 214);
      ctx.strokeStyle = "rgba(176,138,58,0.75)";
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(CW / 2, CH / 2, 150, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([3, 9]);
      ctx.beginPath();
      ctx.arc(CW / 2, CH / 2, 162, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (PIPS[card.rank]) {
      for (const [col, row] of PIPS[card.rank]) {
        drawSuit(ctx, card.suit, CW / 2 + col * 72, 172 + row * 372, 68, row > 0.5);
      }
    } else {
      courtPanel(ctx, card, ink);
    }
  });
}

export function cardBack(): THREE.CanvasTexture {
  return make("card-back", CW, CH, (ctx) => {
    cardStock(ctx, seeded(7));
    const field = (inset: number, r: number) => roundRect(ctx, inset, inset, CW - inset * 2, CH - inset * 2, r);
    const g = ctx.createLinearGradient(0, 0, CW, CH);
    g.addColorStop(0, "#7d1727");
    g.addColorStop(1, "#4a0a15");
    field(26, 20);
    ctx.fillStyle = g;
    ctx.fill();
    // Gold trellis.
    ctx.save();
    field(26, 20);
    ctx.clip();
    for (const [gap, alpha, width] of [[38, 0.5, 2], [19, 0.14, 1]] as const) {
      ctx.strokeStyle = `rgba(230,196,128,${alpha})`;
      ctx.lineWidth = width;
      for (let i = -CH; i < CW + CH; i += gap) {
        ctx.beginPath();
        ctx.moveTo(i, 0);
        ctx.lineTo(i + CH * 0.62, CH);
        ctx.moveTo(i, 0);
        ctx.lineTo(i - CH * 0.62, CH);
        ctx.stroke();
      }
    }
    ctx.restore();
    ctx.strokeStyle = "#dcb96c";
    ctx.lineWidth = 4;
    field(40, 14);
    ctx.stroke();
    ctx.lineWidth = 1.5;
    field(50, 10);
    ctx.stroke();
    // Medallion: symmetric, so the back reads the same either way up.
    ctx.fillStyle = "#56101c";
    ctx.beginPath();
    ctx.ellipse(CW / 2, CH / 2, 98, 134, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.ellipse(CW / 2, CH / 2, 86, 122, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = "#dcb96c";
    drawSuit(ctx, "♦", CW / 2, CH / 2, 120);
    ctx.fillStyle = "#56101c";
    drawSuit(ctx, "♦", CW / 2, CH / 2, 70);
    ctx.fillStyle = "#dcb96c";
    drawSuit(ctx, "♦", CW / 2, CH / 2 - 92, 26);
    drawSuit(ctx, "♦", CW / 2, CH / 2 + 92, 26);
  });
}

// --- characters -------------------------------------------------------------------

/** Tortoise shell: a honeycomb of scutes. Tiles cleanly around the dome. */
export function shellTexture(): THREE.CanvasTexture {
  const R = 512 / (8 * Math.sqrt(3)); // eight scutes across
  const H = Math.round(R * 3 * 4);
  const tex = make("shell", 512, H, (ctx) => {
    ctx.fillStyle = "#3a2718";
    ctx.fillRect(0, 0, 512, H);
    const w = Math.sqrt(3) * R;
    for (let row = -1; row * 1.5 * R < H + R; row++) {
      for (let col = -1; col * w < 512 + w; col++) {
        const cx = col * w + (row % 2 ? w / 2 : 0);
        const cy = row * 1.5 * R;
        const g = ctx.createRadialGradient(cx, cy, 2, cx, cy, R);
        g.addColorStop(0, "#a98048");
        g.addColorStop(0.65, "#7d5832");
        g.addColorStop(1, "#5e4126");
        ctx.fillStyle = g;
        ctx.beginPath();
        for (let k = 0; k < 6; k++) {
          const ang = Math.PI / 6 + (k * Math.PI) / 3;
          ctx.lineTo(cx + Math.cos(ang) * (R - 4.5), cy + Math.sin(ang) * (R - 4.5));
        }
        ctx.closePath();
        ctx.fill();
      }
    }
  });
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2, 1);
  return tex;
}

// --- table ------------------------------------------------------------------------

/** Outer edge of the table (the padded rail). */
export const TABLE_RADIUS = 2.5;
/** The cloth itself; the polished wood ring sits between it and the rail. */
export const FELT_RADIUS = 2.04;

/** Text set along a circle. `top` runs it over the top of the circle instead of along the bottom. */
function arcText(ctx: CanvasRenderingContext2D, text: string, cx: number, cy: number, radius: number, tracking: number, top = false) {
  const widths = [...text].map((ch) => ctx.measureText(ch).width + tracking);
  const total = widths.reduce((a, b) => a + b, 0);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  let at = -total / 2;
  [...text].forEach((ch, i) => {
    const mid = (at + widths[i] / 2) / radius;
    const a = top ? -Math.PI / 2 + mid : Math.PI / 2 - mid;
    ctx.save();
    ctx.translate(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius);
    ctx.rotate(top ? a + Math.PI / 2 : a - Math.PI / 2);
    ctx.fillText(ch, 0, 0);
    ctx.restore();
    at += widths[i];
  });
}

export function feltTexture(spots: { x: number; z: number }[]): THREE.CanvasTexture {
  return make("felt", 2048, 2048, (ctx) => {
    const S = 2048;
    const C = S / 2;
    const unit = S / (2 * FELT_RADIUS); // pixels per world unit
    const px = (world: number) => C + world * unit;
    const rnd = seeded(21);

    const g = ctx.createRadialGradient(C, C, 60, C, C, C);
    g.addColorStop(0, "#1b6d52");
    g.addColorStop(0.55, "#12503c");
    g.addColorStop(1, "#092e22");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, S, S);
    // Nap of the cloth: fine speckle plus faint brushed streaks.
    speckle(ctx, S, S, 150000, 0.05, rnd);
    ctx.lineWidth = 1;
    for (let i = 0; i < 900; i++) {
      ctx.strokeStyle = `rgba(${rnd() < 0.5 ? "255,255,255" : "0,0,0"},${0.012 + rnd() * 0.02})`;
      const x = rnd() * S;
      const y = rnd() * S;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + 40 + rnd() * 120, y + (rnd() - 0.5) * 14);
      ctx.stroke();
    }

    const gold = ctx.createLinearGradient(0, C, 0, S);
    gold.addColorStop(0, "#e9cf8f");
    gold.addColorStop(1, "#c79f4c");
    const ring = (r: number, width: number, alpha = 1) => {
      ctx.globalAlpha = alpha;
      ctx.lineWidth = width;
      ctx.beginPath();
      ctx.arc(C, C, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    };

    ctx.strokeStyle = gold;
    ctx.fillStyle = gold;
    // A soft drop shadow makes the print read as stitched into the cloth.
    ctx.shadowColor = "rgba(0,0,0,0.55)";
    ctx.shadowBlur = 3;
    ctx.shadowOffsetY = 2;
    // Border, inside the wood ring.
    ring(C - 34, 5, 0.9);
    ring(C - 50, 1.5, 0.7);

    // The classic legend, on the viewer's side of the cloth.
    ctx.font = `700 104px ${SERIF}`;
    arcText(ctx, "BLACKJACK PAYS 3 TO 2", C, C, 1.75 * unit, 9);
    ctx.globalAlpha = 0.82;
    ctx.font = `500 43px ${DISPLAY}`;
    arcText(ctx, "DEALER MUST DRAW TO 16 AND STAND ON ALL 17s", C, C, 1.5 * unit, 8);
    ctx.globalAlpha = 1;

    // One betting circle per agent.
    for (const s of spots) {
      ctx.lineWidth = 4;
      ctx.globalAlpha = 0.75;
      ctx.beginPath();
      ctx.arc(px(s.x), px(s.z), 0.2 * unit, 0, Math.PI * 2);
      ctx.stroke();
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(px(s.x), px(s.z), 0.165 * unit, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 0.4;
      drawSuit(ctx, "♦", px(s.x), px(s.z), 46);
      ctx.globalAlpha = 1;
    }

    // Centre crest.
    const crest = 0.43 * unit;
    ctx.globalAlpha = 0.5;
    ring(crest, 3, 0.5);
    ring(crest - 46, 1.5, 0.5);
    ctx.globalAlpha = 0.5;
    ctx.font = `600 30px ${DISPLAY}`;
    arcText(ctx, "AGENT ARENA", C, C, crest - 23, 9, true);
    arcText(ctx, "SAME CARDS FOR EVERY AGENT", C, C, crest - 23, 5);
    ctx.font = `800 150px ${SERIF}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("21", C, C + 8);
    ctx.globalAlpha = 1;
  });
}

/** Figured walnut: used for the table's wood ring, the racks and the bar top. */
export function walnutTexture(): THREE.CanvasTexture {
  const tex = make("walnut", 1024, 1024, (ctx) => {
    const rnd = seeded(5);
    const g = ctx.createLinearGradient(0, 0, 1024, 0);
    g.addColorStop(0, "#6a3d20");
    g.addColorStop(0.5, "#56301a");
    g.addColorStop(1, "#6e4022");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 1024, 1024);
    // Broad figure, then fine grain.
    for (let i = 0; i < 26; i++) {
      ctx.fillStyle = `rgba(${rnd() < 0.6 ? "30,12,4" : "150,96,48"},${0.05 + rnd() * 0.09})`;
      const y = rnd() * 1024;
      ctx.fillRect(0, y, 1024, 12 + rnd() * 46);
    }
    for (let i = 0; i < 420; i++) {
      const y0 = rnd() * 1024;
      const amp = 2 + rnd() * 7;
      const freq = 0.004 + rnd() * 0.01;
      const phase = rnd() * 6.28;
      ctx.strokeStyle = `rgba(${rnd() < 0.75 ? "26,10,3" : "190,130,70"},${0.06 + rnd() * 0.2})`;
      ctx.lineWidth = 0.6 + rnd() * 1.6;
      ctx.beginPath();
      for (let x = 0; x <= 1024; x += 16) {
        const y = y0 + Math.sin(x * freq + phase) * amp;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  });
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

/** Height map for leather grain. */
export function leatherBump(): THREE.CanvasTexture {
  const tex = make(
    "leather-bump",
    512,
    512,
    (ctx) => {
      const rnd = seeded(11);
      ctx.fillStyle = "#808080";
      ctx.fillRect(0, 0, 512, 512);
      for (let i = 0; i < 9000; i++) {
        const v = Math.floor(70 + rnd() * 120);
        ctx.fillStyle = `rgba(${v},${v},${v},0.5)`;
        ctx.beginPath();
        ctx.arc(rnd() * 512, rnd() * 512, 1.5 + rnd() * 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
    },
    true,
  );
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

/** Dashes for the stitching on the rail. */
export function stitchTexture(): THREE.CanvasTexture {
  const tex = make("stitch", 64, 8, (ctx) => {
    ctx.clearRect(0, 0, 64, 8);
    ctx.fillStyle = "#e9d9b4";
    ctx.fillRect(8, 0, 40, 8);
  });
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

// --- room ------------------------------------------------------------------------

/** Old brick. Returns the colour map and a matching height map. */
export function brickTextures(): { map: THREE.CanvasTexture; bump: THREE.CanvasTexture } {
  const W = 1024;
  const BW = 128;
  const BH = 46;
  const M = 7; // mortar
  const layout = (each: (x: number, y: number, w: number, h: number, rnd: () => number) => void) => {
    const rnd = seeded(33);
    for (let row = 0, y = 0; y < W; row++, y += BH + M) {
      const shift = row % 2 ? BW / 2 : 0;
      for (let x = -shift; x < W; x += BW + M) each(x, y, BW, BH, rnd);
    }
  };
  const map = make("brick", W, W, (ctx) => {
    ctx.fillStyle = "#3b322c";
    ctx.fillRect(0, 0, W, W);
    layout((x, y, w, h, rnd) => {
      const k = 0.62 + rnd() * 0.5;
      const tone = rnd();
      const [r, g, b] = tone < 0.12 ? [70, 44, 38] : tone < 0.3 ? [140, 70, 46] : [118, 50, 36];
      ctx.fillStyle = `rgb(${r * k},${g * k},${b * k})`;
      ctx.fillRect(x, y, w, h);
      for (let i = 0; i < 50; i++) {
        ctx.fillStyle = `rgba(${rnd() < 0.6 ? "0,0,0" : "230,190,160"},${rnd() * 0.14})`;
        ctx.fillRect(x + rnd() * w, y + rnd() * h, 2 + rnd() * 5, 1 + rnd() * 3);
      }
      // Worn lower edge.
      ctx.fillStyle = "rgba(0,0,0,0.22)";
      ctx.fillRect(x, y + h - 4, w, 4);
    });
    speckle(ctx, W, W, 9000, 0.1, seeded(34));
  });
  const bump = make(
    "brick-bump",
    W,
    W,
    (ctx) => {
      ctx.fillStyle = "#1c1c1c";
      ctx.fillRect(0, 0, W, W);
      layout((x, y, w, h, rnd) => {
        const v = Math.floor(170 + rnd() * 60);
        ctx.fillStyle = `rgb(${v},${v},${v})`;
        ctx.fillRect(x + 1, y + 1, w - 2, h - 2);
      });
      speckle(ctx, W, W, 14000, 0.22, seeded(35), 3);
    },
    true,
  );
  for (const t of [map, bump]) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return { map, bump };
}

/** Dark boards for the floor, wainscot and bar front. */
export function plankTexture(key: string, base: [number, number, number], planks = 14): THREE.CanvasTexture {
  const tex = make(`planks-${key}`, 1024, 512, (ctx) => {
    const rnd = seeded(key.length * 97 + planks);
    const w = 1024 / planks;
    for (let i = 0; i < planks; i++) {
      const k = 0.74 + rnd() * 0.5;
      ctx.fillStyle = `rgb(${base[0] * k},${base[1] * k},${base[2] * k})`;
      ctx.fillRect(i * w, 0, w, 512);
      for (let g = 0; g < 30; g++) {
        ctx.fillStyle = `rgba(0,0,0,${0.05 + rnd() * 0.13})`;
        ctx.fillRect(i * w + rnd() * w, 0, 1 + rnd() * 2, 512);
      }
      ctx.fillStyle = "rgba(0,0,0,0.65)";
      ctx.fillRect(i * w, 0, 3, 512);
      ctx.fillStyle = "rgba(255,220,180,0.05)";
      ctx.fillRect(i * w + 3, 0, 2, 512);
    }
  });
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

/** A neon sign in script: outlined tubes, a hot core, and an underline swash. */
export function neonScript(text: string, color: string): THREE.CanvasTexture {
  return make(`neon-${text}-${color}`, 1536, 512, (ctx) => {
    ctx.clearRect(0, 0, 1536, 512);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `400 300px ${SCRIPT}`;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    const tubes = (width: number) => {
      ctx.lineWidth = width;
      ctx.strokeText(text, 768, 220);
      ctx.beginPath();
      ctx.moveTo(250, 418);
      ctx.bezierCurveTo(520, 372, 980, 452, 1300, 392);
      ctx.stroke();
    };
    for (const [blur, width, alpha] of [[70, 20, 0.5], [30, 13, 0.8], [10, 8, 1]] as const) {
      ctx.shadowColor = color;
      ctx.shadowBlur = blur;
      ctx.strokeStyle = color;
      ctx.globalAlpha = alpha;
      tubes(width);
    }
    ctx.globalAlpha = 1;
    ctx.shadowBlur = 6;
    ctx.strokeStyle = "#fff4ea";
    tubes(3);
  });
}

/** A small round neon, for a side wall. */
export function neonBadge(text: string, color: string): THREE.CanvasTexture {
  return make(`neon-badge-${text}-${color}`, 512, 512, (ctx) => {
    ctx.clearRect(0, 0, 512, 512);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `600 230px ${DISPLAY}`;
    ctx.lineJoin = "round";
    const tubes = (width: number) => {
      ctx.lineWidth = width;
      ctx.strokeText(text, 256, 268);
      ctx.beginPath();
      ctx.arc(256, 256, 205, 0, Math.PI * 2);
      ctx.stroke();
    };
    for (const [blur, width, alpha] of [[60, 18, 0.5], [24, 11, 0.85], [8, 7, 1]] as const) {
      ctx.shadowColor = color;
      ctx.shadowBlur = blur;
      ctx.strokeStyle = color;
      ctx.globalAlpha = alpha;
      tubes(width);
    }
    ctx.globalAlpha = 1;
    ctx.shadowBlur = 5;
    ctx.strokeStyle = "#fff6e6";
    tubes(2.5);
  });
}

/** Framed prints for the walls: aged paper, a suit, a line of type. */
export function posterTexture(which: number): THREE.CanvasTexture {
  const prints: { suit: Suit; title: string; sub: string; ink: string; paper: string }[] = [
    { suit: "♠", title: "HOUSE RULES", sub: "No bluffing the dealer", ink: "#1d1a18", paper: "#d9c7a0" },
    { suit: "♥", title: "LADY LUCK", sub: "Open late · Tables nightly", ink: "#8a1420", paper: "#e2d2ae" },
    { suit: "♣", title: "TWENTY ONE", sub: "Same deck for all", ink: "#22302a", paper: "#cfc09c" },
  ];
  const p = prints[which % prints.length];
  return make(`poster-${which}`, 384, 512, (ctx) => {
    const rnd = seeded(50 + which);
    ctx.fillStyle = p.paper;
    ctx.fillRect(0, 0, 384, 512);
    speckle(ctx, 384, 512, 5000, 0.12, rnd, 3);
    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 5;
    ctx.strokeRect(22, 22, 340, 468);
    ctx.lineWidth = 1.5;
    ctx.strokeRect(32, 32, 320, 448);
    ctx.fillStyle = p.ink;
    drawSuit(ctx, p.suit, 192, 216, 210);
    ctx.textAlign = "center";
    ctx.font = `700 54px ${DISPLAY}`;
    ctx.fillText(p.title, 192, 400);
    ctx.font = `italic 500 22px ${SERIF}`;
    ctx.fillText(p.sub, 192, 440);
    // Foxing and a fold.
    for (let i = 0; i < 12; i++) {
      ctx.fillStyle = `rgba(110,70,30,${0.04 + rnd() * 0.08})`;
      ctx.beginPath();
      ctx.arc(rnd() * 384, rnd() * 512, 10 + rnd() * 40, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = "rgba(0,0,0,0.08)";
    ctx.fillRect(0, 254, 384, 2);
  });
}

// --- chips -----------------------------------------------------------------------

/** Striped edge for a stack of chips. */
export function chipEdge(color: string): THREE.CanvasTexture {
  const tex = make(`chip-${color}`, 64, 64, (ctx) => {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 64, 64);
    ctx.fillStyle = "rgba(255,250,235,0.92)";
    for (let x = 0; x < 64; x += 16) ctx.fillRect(x, 0, 6, 64);
    ctx.fillStyle = "rgba(0,0,0,0.4)";
    ctx.fillRect(0, 59, 64, 5);
  });
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 1);
  return tex;
}

/** Top of a chip: edge inserts, an inlay ring and a centre mark. */
export function chipTop(color: string): THREE.CanvasTexture {
  return make(`chip-top-${color}`, 128, 128, (ctx) => {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 128, 128);
    ctx.save();
    ctx.translate(64, 64);
    ctx.fillStyle = "rgba(255,250,235,0.92)";
    for (let i = 0; i < 12; i++) {
      ctx.rotate(Math.PI / 6);
      ctx.fillRect(-5, -64, 10, 15);
    }
    ctx.restore();
    ctx.strokeStyle = "rgba(255,250,235,0.9)";
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(64, 64, 41, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = "rgba(0,0,0,0.28)";
    ctx.beginPath();
    ctx.arc(64, 64, 34, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "rgba(255,250,235,0.9)";
    drawSuit(ctx, "♦", 64, 64, 30);
  });
}
