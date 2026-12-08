import { useEffect, useState, useSyncExternalStore, type CSSProperties } from "react";
import { arena } from "./game/store";
import { Scene } from "./scene/Scene";
import { Hud } from "./ui/Hud";
import { Pins } from "./ui/Pins";

/** How much of the screen the betting panel covers: a side column, or a bottom sheet on narrow screens. */
function useHudInset() {
  const [size, setSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  useEffect(() => {
    const onResize = () => setSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const compact = size.w < 880;
  return compact
    ? { compact, right: 0, bottom: Math.min(420, Math.round(size.h * 0.49)) }
    : { compact, right: size.w < 1180 ? 328 : 356, bottom: 0 };
}

export function App() {
  const state = useSyncExternalStore(arena.subscribe, arena.getState);
  const [selected, setSelected] = useState(0);
  const inset = useHudInset();

  useEffect(() => {
    arena.start();
    return () => arena.stop();
  }, []);

  return (
    <div
      className={inset.compact ? "stage is-compact" : "stage"}
      style={{ "--panel": `${inset.right}px`, "--sheet": `${inset.bottom}px` } as CSSProperties}
    >
      <div className="scene">
        <Scene state={state} selected={selected} onSelect={setSelected} inset={inset} />
      </div>
      <div className="vignette" />
      <Pins state={state} selected={selected} onSelect={setSelected} />
      <Hud state={state} selected={selected} onSelect={setSelected} />
    </div>
  );
}
