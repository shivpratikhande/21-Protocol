import "@fontsource/oswald/400.css";
import "@fontsource/oswald/500.css";
import "@fontsource/oswald/600.css";
import "@fontsource/oswald/700.css";
import "@fontsource/barlow/400.css";
import "@fontsource/barlow/500.css";
import "@fontsource/barlow/600.css";
import "@fontsource/barlow/700.css";
import "@fontsource/barlow/500-italic.css";
import "@fontsource/playfair-display/700.css";
import "@fontsource/playfair-display/800.css";
import "@fontsource/playfair-display/500-italic.css";
import "@fontsource/playfair-display/700-italic.css";
import "@fontsource/yellowtail/400.css";
import "./styles.css";
import { createRoot } from "react-dom/client";
import { App } from "./App";

/** Faces that are painted onto canvas textures (cards, felt, neon), so they must be loaded first. */
const CANVAS_FONTS = [
  '800 64px "Playfair Display"',
  '700 64px "Playfair Display"',
  'italic 500 64px "Playfair Display"',
  "500 64px Oswald",
  "600 64px Oswald",
  "700 64px Oswald",
  "400 64px Yellowtail",
];

async function boot() {
  await Promise.race([
    Promise.all(CANVAS_FONTS.map((f) => document.fonts.load(f))),
    new Promise((resolve) => setTimeout(resolve, 2500)),
  ]);
  createRoot(document.getElementById("root")!).render(<App />);
}

void boot();
