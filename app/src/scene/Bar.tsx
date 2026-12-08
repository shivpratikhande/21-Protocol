/**
 * The room behind the table: brick walls, a bar counter with stools, a mirrored
 * back bar full of bottles, pendant lamps and the neon sign. Everything is built
 * from primitives and canvas textures.
 */
import { useFrame } from "@react-three/fiber";
import { useMemo, useRef } from "react";
import * as THREE from "three";
import { brickTextures, neonBadge, neonScript, plankTexture, posterTexture, walnutTexture } from "./textures";

const WALL_Z = -6.7;
const COUNTER_Z = -5.0;
/** One repeat of the brick texture covers this much wall. */
const BRICK_W = 3.2;
const BRICK_H = 2.8;

/** A private copy of a shared texture with its own tiling. */
function tiled(source: THREE.Texture, x: number, y: number): THREE.Texture {
  const t = source.clone();
  t.repeat.set(x, y);
  t.needsUpdate = true;
  return t;
}

/** Colours above 1 read as light sources to the bloom pass. */
const hot = (color: string, power: number) => new THREE.Color(color).multiplyScalar(power);

function useMaterials() {
  return useMemo(() => {
    const brick = brickTextures();
    const brickMat = (w: number, h: number) =>
      new THREE.MeshStandardMaterial({
        map: tiled(brick.map, w / BRICK_W, h / BRICK_H),
        bumpMap: tiled(brick.bump, w / BRICK_W, h / BRICK_H),
        bumpScale: 5,
        roughness: 0.93,
      });
    const walnut = (x: number, y: number) =>
      new THREE.MeshPhysicalMaterial({ map: tiled(walnutTexture(), x, y), color: "#a48672", roughness: 0.4, clearcoat: 0.9, clearcoatRoughness: 0.15 });
    const panel = (x: number, y: number) =>
      new THREE.MeshStandardMaterial({ map: tiled(plankTexture("panel", [58, 34, 22], 16), x, y), roughness: 0.6 });
    return {
      backWall: brickMat(26, 8),
      sideWall: brickMat(16, 8),
      pillar: brickMat(0.8, 8),
      floor: new THREE.MeshStandardMaterial({ map: tiled(plankTexture("floor", [50, 30, 19], 12), 5, 7), roughness: 0.5, metalness: 0.05 }),
      wainscot: panel(6, 1),
      counterFront: panel(4, 1),
      counterTop: walnut(5, 0.5),
      shelf: walnut(5, 0.25),
      darkWood: new THREE.MeshStandardMaterial({ color: "#1a0f0a", roughness: 0.55 }),
      brass: new THREE.MeshStandardMaterial({ color: "#c79a45", metalness: 1, roughness: 0.28 }),
      steel: new THREE.MeshStandardMaterial({ color: "#2a2725", metalness: 0.9, roughness: 0.35 }),
      leather: new THREE.MeshPhysicalMaterial({ color: "#4a1712", roughness: 0.5, clearcoat: 0.3, clearcoatRoughness: 0.5 }),
      mirror: new THREE.MeshStandardMaterial({ color: "#5a463a", metalness: 1, roughness: 0.16 }),
      led: new THREE.MeshBasicMaterial({ color: hot("#ffb060", 3.4), toneMapped: false }),
      bulb: new THREE.MeshBasicMaterial({ color: hot("#ffd9a0", 7), toneMapped: false }),
      shade: new THREE.MeshStandardMaterial({ color: "#20130c", roughness: 0.4, metalness: 0.6, side: THREE.DoubleSide, emissive: "#ff9a40", emissiveIntensity: 0.22 }),
      frame: new THREE.MeshStandardMaterial({ color: "#2a170d", roughness: 0.45 }),
    };
  }, []);
}

type Materials = ReturnType<typeof useMaterials>;

// --- bottles ---------------------------------------------------------------------

const PROFILES: [number, number][][] = [
  // wine
  [[0, 0], [0.056, 0], [0.059, 0.02], [0.059, 0.22], [0.05, 0.27], [0.022, 0.33], [0.02, 0.42], [0.025, 0.425], [0.025, 0.445], [0, 0.445]],
  // whiskey
  [[0, 0], [0.072, 0], [0.075, 0.015], [0.075, 0.2], [0.062, 0.245], [0.026, 0.275], [0.024, 0.33], [0.03, 0.335], [0.03, 0.355], [0, 0.355]],
  // tall liqueur
  [[0, 0], [0.046, 0], [0.048, 0.02], [0.048, 0.29], [0.036, 0.35], [0.019, 0.39], [0.018, 0.48], [0.023, 0.485], [0.023, 0.5], [0, 0.5]],
];
const GLASS = ["#6a3410", "#1f5a34", "#74231a", "#c9a455", "#24506b", "#2a1a12", "#a8702a", "#d7d2c4"];
const LABELS = ["#e8dcc0", "#17120f", "#8a1a1a", "#c9a24d"];

function Bottles({ rows }: { rows: { y: number; z: number }[] }) {
  const kit = useMemo(() => {
    const bodies = PROFILES.map((p) => new THREE.LatheGeometry(p.map(([x, y]) => new THREE.Vector2(x, y)), 20));
    const bands = PROFILES.map((p) => new THREE.CylinderGeometry(p[2][0] * 1.03, p[2][0] * 1.03, p[3][1] * 0.52, 18, 1, true, -1.25, 2.5));
    const glass = GLASS.map(
      (color) =>
        new THREE.MeshPhysicalMaterial({
          color,
          roughness: 0.1,
          transparent: true,
          opacity: 0.9,
          emissive: color,
          emissiveIntensity: 0.1,
          clearcoat: 1,
          clearcoatRoughness: 0.05,
          envMapIntensity: 1.8,
        }),
    );
    const labels = LABELS.map((color) => new THREE.MeshStandardMaterial({ color, roughness: 0.8 }));
    let seed = 77;
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const list: { x: number; y: number; z: number; kind: number; glass: number; label: number; turn: number }[] = [];
    for (const row of rows) {
      for (let x = -4.72; x < 4.72; x += 0.2 + rnd() * 0.09) {
        if (Math.abs(Math.abs(x) - 1.63) < 0.16) continue; // cabinet posts
        list.push({
          x,
          y: row.y,
          z: row.z + (rnd() - 0.5) * 0.08,
          kind: Math.floor(rnd() * PROFILES.length),
          glass: Math.floor(rnd() * GLASS.length),
          label: Math.floor(rnd() * LABELS.length),
          turn: (rnd() - 0.5) * 0.9,
        });
      }
    }
    return { bodies, bands, glass, labels, list };
  }, [rows]);
  return (
    <group>
      {kit.list.map((b, i) => (
        <group key={i} position={[b.x, b.y, b.z]} rotation={[0, b.turn, 0]}>
          <mesh geometry={kit.bodies[b.kind]} material={kit.glass[b.glass]} />
          <mesh geometry={kit.bands[b.kind]} material={kit.labels[b.label]} position={[0, PROFILES[b.kind][3][1] * 0.52, 0]} />
        </group>
      ))}
    </group>
  );
}

const BOTTLE_ROWS = [
  { y: 1.262, z: WALL_Z + 0.34 },
  { y: 1.845, z: WALL_Z + 0.26 },
];

/** Mirrored cabinet on the back wall, lit from under its shelf and cornice. */
function BackBar({ m }: { m: Materials }) {
  return (
    <group>
      <mesh position={[0, 0.6, WALL_Z + 0.36]} material={m.counterFront}>
        <boxGeometry args={[10.1, 1.2, 0.66]} />
      </mesh>
      <mesh position={[0, 1.23, WALL_Z + 0.38]} material={m.counterTop}>
        <boxGeometry args={[10.3, 0.06, 0.76]} />
      </mesh>
      <mesh position={[0, 1.86, WALL_Z + 0.07]} material={m.mirror}>
        <planeGeometry args={[9.7, 1.2]} />
      </mesh>
      <mesh position={[0, 1.82, WALL_Z + 0.24]} material={m.shelf}>
        <boxGeometry args={[9.7, 0.045, 0.36]} />
      </mesh>
      {[-4.93, -1.63, 1.63, 4.93].map((x) => (
        <mesh key={x} position={[x, 1.88, WALL_Z + 0.24]} material={m.darkWood}>
          <boxGeometry args={[0.16, 1.24, 0.42]} />
        </mesh>
      ))}
      <mesh position={[0, 2.56, WALL_Z + 0.28]} material={m.darkWood}>
        <boxGeometry args={[10.3, 0.2, 0.54]} />
      </mesh>
      <mesh position={[0, 2.67, WALL_Z + 0.3]} material={m.brass}>
        <boxGeometry args={[10.36, 0.02, 0.6]} />
      </mesh>
      {/* Light strips: under the cornice and under the shelf. */}
      <mesh position={[0, 2.45, WALL_Z + 0.45]} material={m.led}>
        <boxGeometry args={[9.5, 0.018, 0.03]} />
      </mesh>
      <mesh position={[0, 1.79, WALL_Z + 0.38]} material={m.led}>
        <boxGeometry args={[9.5, 0.014, 0.025]} />
      </mesh>
      <Bottles rows={BOTTLE_ROWS} />
      <pointLight position={[-2.9, 2.2, WALL_Z + 1.2]} color="#ffa655" intensity={3.4} distance={6} decay={2} />
      <pointLight position={[2.9, 2.2, WALL_Z + 1.2]} color="#ffa655" intensity={3.4} distance={6} decay={2} />
    </group>
  );
}

function Stool({ x, m }: { x: number; m: Materials }) {
  return (
    <group position={[x, 0, COUNTER_Z + 0.72]}>
      <mesh position={[0, 0.86, 0]} material={m.leather} castShadow>
        <cylinderGeometry args={[0.29, 0.26, 0.11, 28]} />
      </mesh>
      <mesh position={[0, 0.79, 0]} material={m.brass}>
        <cylinderGeometry args={[0.27, 0.27, 0.03, 28]} />
      </mesh>
      <mesh position={[0, 0.4, 0]} material={m.steel}>
        <cylinderGeometry args={[0.035, 0.035, 0.8, 12]} />
      </mesh>
      <mesh position={[0, 0.34, 0]} rotation={[Math.PI / 2, 0, 0]} material={m.brass}>
        <torusGeometry args={[0.2, 0.014, 8, 28]} />
      </mesh>
      <mesh position={[0, 0.02, 0]} material={m.steel}>
        <cylinderGeometry args={[0.24, 0.27, 0.04, 28]} />
      </mesh>
    </group>
  );
}

/** The bar counter in front of the back bar, with stools, a foot rail and a tap tower. */
function Counter({ m }: { m: Materials }) {
  return (
    <group>
      <mesh position={[0, 0.58, COUNTER_Z]} material={m.counterFront} castShadow receiveShadow>
        <boxGeometry args={[11.6, 1.16, 0.62]} />
      </mesh>
      <mesh position={[0, 1.2, COUNTER_Z + 0.06]} material={m.counterTop} castShadow receiveShadow>
        <boxGeometry args={[12, 0.08, 0.92]} />
      </mesh>
      <mesh position={[0, 1.15, COUNTER_Z + 0.5]} material={m.darkWood}>
        <boxGeometry args={[12, 0.05, 0.05]} />
      </mesh>
      <mesh position={[0, 0.2, COUNTER_Z + 0.44]} rotation={[0, 0, Math.PI / 2]} material={m.brass}>
        <cylinderGeometry args={[0.03, 0.03, 11.6, 12]} />
      </mesh>
      {[-4.6, -2.3, 0, 2.3, 4.6].map((x) => (
        <Stool key={x} x={x} m={m} />
      ))}
      {/* Tap tower. */}
      <group position={[1.5, 1.24, COUNTER_Z + 0.05]}>
        <mesh position={[0, 0.2, 0]} material={m.brass}>
          <cylinderGeometry args={[0.055, 0.07, 0.4, 16]} />
        </mesh>
        <mesh position={[0, 0.4, 0]} rotation={[0, 0, Math.PI / 2]} material={m.brass}>
          <cylinderGeometry args={[0.045, 0.045, 0.62, 16]} />
        </mesh>
        {[-0.22, 0, 0.22].map((x, i) => (
          <mesh key={x} position={[x, 0.56, 0.05]} rotation={[-0.25, 0, 0]}>
            <boxGeometry args={[0.05, 0.24, 0.05]} />
            <meshStandardMaterial color={["#17120f", "#7a1818", "#e8dcc0"][i]} roughness={0.35} />
          </mesh>
        ))}
      </group>
    </group>
  );
}

function Pendant({ x, m, lit }: { x: number; m: Materials; lit: boolean }) {
  return (
    <group position={[x, 0, COUNTER_Z + 0.1]}>
      <mesh position={[0, 4.6, 0]} material={m.steel}>
        <cylinderGeometry args={[0.01, 0.01, 2, 6]} />
      </mesh>
      <mesh position={[0, 3.52, 0]} material={m.shade}>
        <cylinderGeometry args={[0.07, 0.3, 0.26, 28, 1, true]} />
      </mesh>
      <mesh position={[0, 3.44, 0]} material={m.bulb}>
        <sphereGeometry args={[0.07, 14, 10]} />
      </mesh>
      {lit ? <pointLight position={[0, 3.3, 0.1]} color="#ffb060" intensity={4.4} distance={6.5} decay={2} /> : null}
    </group>
  );
}

function Pillar({ x, poster, m }: { x: number; poster: number; m: Materials }) {
  const print = useMemo(() => posterTexture(poster), [poster]);
  return (
    <group position={[x, 0, -3.7]}>
      <mesh position={[0, 4, 0]} material={m.pillar} castShadow receiveShadow>
        <boxGeometry args={[0.8, 8, 0.8]} />
      </mesh>
      <mesh position={[0, 0.2, 0]} material={m.darkWood}>
        <boxGeometry args={[0.9, 0.4, 0.9]} />
      </mesh>
      {/* Framed print. */}
      <mesh position={[0, 2.1, 0.41]} material={m.frame}>
        <boxGeometry args={[0.62, 0.8, 0.03]} />
      </mesh>
      <mesh position={[0, 2.1, 0.428]}>
        <planeGeometry args={[0.54, 0.72]} />
        <meshStandardMaterial map={print} roughness={0.85} />
      </mesh>
      {/* Sconce above it. */}
      <mesh position={[0, 3.05, 0.45]} material={m.brass}>
        <boxGeometry args={[0.1, 0.16, 0.1]} />
      </mesh>
      <mesh position={[0, 3.0, 0.56]} material={m.shade}>
        <cylinderGeometry args={[0.06, 0.15, 0.16, 20, 1, true]} />
      </mesh>
      <mesh position={[0, 2.96, 0.56]} material={m.bulb}>
        <sphereGeometry args={[0.045, 12, 8]} />
      </mesh>
      <pointLight position={[0, 2.75, 0.75]} color="#ffb060" intensity={1.9} distance={4.5} decay={2} />
    </group>
  );
}

/** The neon over the back bar, with the red wash it throws on the brick. */
function Sign() {
  const script = useMemo(() => neonScript("Agent Arena", "#ff3524"), []);
  const badge = useMemo(() => neonBadge("21", "#ffb347"), []);
  const tubes = useRef<THREE.MeshBasicMaterial>(null!);
  const light = useRef<THREE.PointLight>(null!);
  const full = useMemo(() => hot("#ffffff", 2.5), []);

  useFrame(({ clock }) => {
    // An occasional stutter, like a tired transformer.
    const t = clock.elapsedTime;
    const dip = Math.sin(t * 37) > 0.93 && Math.sin(t * 0.9) > 0.86 ? 0.55 : 1;
    tubes.current.color.copy(full).multiplyScalar(dip);
    light.current.intensity = 8 * dip;
  });

  return (
    <group>
      <mesh position={[0, 3.26, WALL_Z + 0.12]}>
        <planeGeometry args={[3.5, 1.17]} />
        <meshBasicMaterial ref={tubes} map={script} transparent toneMapped={false} depthWrite={false} />
      </mesh>
      <pointLight ref={light} position={[0, 3.25, WALL_Z + 0.9]} color="#ff3524" intensity={8} distance={8.5} decay={2} />
      <mesh position={[3.95, 3.3, WALL_Z + 0.1]}>
        <planeGeometry args={[0.92, 0.92]} />
        <meshBasicMaterial map={badge} color={hot("#ffffff", 2.3)} transparent toneMapped={false} depthWrite={false} />
      </mesh>
    </group>
  );
}

export function Bar() {
  const m = useMaterials();
  const wallPrint = useMemo(() => posterTexture(2), []);
  return (
    <group>
      <mesh rotation={[-Math.PI / 2, 0, 0]} material={m.floor} receiveShadow>
        <planeGeometry args={[26, 26]} />
      </mesh>
      <mesh position={[0, 4, WALL_Z]} material={m.backWall}>
        <planeGeometry args={[26, 8]} />
      </mesh>
      {[-1, 1].map((s) => (
        <mesh key={s} position={[s * 8.6, 4, -1]} rotation={[0, (-s * Math.PI) / 2, 0]} material={m.sideWall}>
          <planeGeometry args={[16, 8]} />
        </mesh>
      ))}
      {/* Wainscot and rail on the back wall, either side of the cabinet. */}
      <mesh position={[0, 0.65, WALL_Z + 0.03]} material={m.wainscot}>
        <planeGeometry args={[26, 1.3]} />
      </mesh>
      <mesh position={[0, 1.32, WALL_Z + 0.05]} material={m.darkWood}>
        <boxGeometry args={[26, 0.07, 0.08]} />
      </mesh>
      {/* Ceiling beams, seen on taller screens. */}
      {[-5.6, -2.2, 1.2].map((z) => (
        <mesh key={z} position={[0, 5.4, z]} material={m.darkWood}>
          <boxGeometry args={[18, 0.34, 0.36]} />
        </mesh>
      ))}

      <BackBar m={m} />
      <Counter m={m} />
      {[-5.9, -3.3, 3.3, 5.9].map((x, i) => (
        <Pendant key={x} x={x} m={m} lit={i === 1 || i === 2} />
      ))}
      <Pillar x={-5.6} poster={0} m={m} />
      <Pillar x={5.6} poster={1} m={m} />
      <Sign />

      {/* A framed print on the brick, balancing the round neon on the other side. */}
      <mesh position={[-3.95, 3.3, WALL_Z + 0.05]} material={m.frame}>
        <boxGeometry args={[0.86, 1.1, 0.04]} />
      </mesh>
      <mesh position={[-3.95, 3.3, WALL_Z + 0.075]}>
        <planeGeometry args={[0.76, 1.0]} />
        <meshStandardMaterial map={wallPrint} roughness={0.85} />
      </mesh>
    </group>
  );
}
