/**
 * The four players. Each agent is a modelled, rigged and animated character
 * from Quaternius's "Ultimate Monsters" pack (CC0), loaded from /models.
 *
 * The files share one skeleton and one set of clips, so the acting below is
 * written once: a mood picks a clip, and the head is steered on top of it.
 */
import { useGLTF } from "@react-three/drei";
import { useFrame } from "@react-three/fiber";
import { Suspense, useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { clone } from "three/examples/jsm/utils/SkeletonUtils.js";
import { AGENTS, type AgentProfile } from "../game/blackjack";
import type { Mood, SeatView } from "../game/store";
import { Bankroll } from "./Chips";
import { AGENT_RADIUS, onArc, SEAT_ANGLES, TABLE_Y } from "./layout";
import { Anchor } from "./pins";

type Kind = AgentProfile["style"];
type Clip = "Death" | "Duck" | "HitReact" | "Idle" | "Jump" | "No" | "Punch" | "Wave" | "Yes";

interface Character {
  /** File under /models. */
  file: string;
  /** Size against the modelled size. */
  scale: number;
  /** The highest point of the model (crest, tuft or halo), where a crown would rest. */
  top: [number, number, number];
  /** Props in the file that do not belong at a card table. */
  hide?: string[];
}

/** One per playing style, picked so each wears its seat's colour: blue, amber, green, red. */
const CAST: Record<Kind, Character> = {
  basic: { file: "Yeti", scale: 0.66, top: [0, 2.8, 0.45] },
  timid: { file: "Frog", scale: 0.66, top: [0, 2.66, 0.4] },
  aggressive: { file: "Orc", scale: 0.6, top: [0, 3.17, 0.24], hide: ["Orc_Weapon"] },
  dealer: { file: "Demon", scale: 0.6, top: [0, 3.08, 0.2], hide: ["Trident"] },
};

/** They are short, so each stands on a bar stool to see over the rail. */
const STOOL = 0.74;

const url = (c: Character) => `/models/${c.file}.gltf`;

/** Where the top of each seat's head is right now, so the winner's crown can sit on it. */
const HEAD_TOP: (THREE.Vector3 | undefined)[] = [];

export function headTop(seat: number): THREE.Vector3 | undefined {
  return HEAD_TOP[seat];
}

// --- acting ------------------------------------------------------------------------

interface Act {
  clip: Clip;
  /** Play through once instead of looping. */
  once?: boolean;
  /** With `once`: stop this far through the clip (0..1) and hold the pose. */
  hold?: number;
  speed?: number;
}

const ACTING: Record<Mood, Act> = {
  idle: { clip: "Idle" },
  thinking: { clip: "Idle", speed: 0.55 },
  pleased: { clip: "Yes", speed: 1.15 },
  sour: { clip: "No", speed: 0.9 },
  // Ducks and covers its head, and stays there until the next hand.
  bust: { clip: "Duck", once: true, hold: 0.45 },
  folded: { clip: "Idle", speed: 0.4 },
};
/** Whoever takes the table waves to the room. */
const CHAMPION: Act = { clip: "Wave" };

const REST = { pitch: 0, yaw: 0, roll: 0 };

/** Extra turn of the head on top of the clip: where the character is looking. */
function gaze(mood: Mood, t: number) {
  switch (mood) {
    case "thinking":
      return { pitch: 0.34 + Math.sin(t * 2.3) * 0.03, yaw: Math.sin(t * 0.9) * 0.1, roll: Math.sin(t * 1.3) * 0.08 };
    case "bust":
      return { pitch: 0.3, yaw: 0, roll: 0.12 };
    case "folded":
      return { pitch: 0.05, yaw: 0.4, roll: 0 };
    case "pleased":
    case "sour":
      return REST;
    default:
      return { pitch: 0.06 + Math.sin(t * 0.8) * 0.03, yaw: Math.sin(t * 0.45) * 0.22, roll: 0 };
  }
}

/**
 * A point given in the model's bind pose, expressed in one joint's frame. The
 * skin's own bind matrices are used: the file's resting pose is not its bind pose.
 */
function bindLocal(model: THREE.Object3D, joint: THREE.Object3D, point: [number, number, number]): THREE.Vector3 | null {
  const skins: THREE.SkinnedMesh[] = [];
  model.traverse((o) => {
    if ((o as THREE.SkinnedMesh).isSkinnedMesh) skins.push(o as THREE.SkinnedMesh);
  });
  for (const skin of skins) {
    const i = skin.skeleton.bones.indexOf(joint as THREE.Bone);
    if (i >= 0) return new THREE.Vector3(...point).applyMatrix4(skin.bindMatrix).applyMatrix4(skin.skeleton.boneInverses[i]);
  }
  return null;
}

interface MascotProps {
  seat: SeatView;
  /** This seat has taken the table. */
  champion: boolean;
  onSelect: (seat: number) => void;
}

function Figure({ seat, champion }: { seat: SeatView; champion: boolean }) {
  const who = CAST[AGENTS[seat.seat].style];
  const gltf = useGLTF(url(who));

  // Each seat needs its own skeleton, so the shared file is cloned bone for bone.
  const model = useMemo(() => {
    const copy = clone(gltf.scene);
    copy.traverse((o) => {
      if (who.hide?.includes(o.name)) o.visible = false;
      const mesh = o as THREE.SkinnedMesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = true;
      // The bounds are those of the rest pose; an animated figure would be culled wrongly.
      mesh.frustumCulled = false;
      const material = (mesh.material as THREE.MeshStandardMaterial).clone();
      material.roughness = 0.72;
      material.metalness = 0;
      material.envMapIntensity = 0.7;
      mesh.material = material;
    });
    return copy;
  }, [gltf.scene, who]);

  const mixer = useMemo(() => new THREE.AnimationMixer(model), [model]);
  const head = useMemo(() => model.getObjectByName("Head") ?? null, [model]);
  // The model's highest point, held in the head joint's own frame so it follows every nod.
  const tip = useMemo(() => (head ? bindLocal(model, head, who.top) : null), [head, model, who]);
  const top = useMemo(() => new THREE.Vector3(), []);
  const playing = useRef<{ action: THREE.AnimationAction; stopAt: number | null } | null>(null);
  const look = useRef({ pitch: 0, yaw: 0, roll: 0 });

  useEffect(() => {
    const act: Act = champion ? CHAMPION : ACTING[seat.mood];
    const clip = THREE.AnimationClip.findByName(gltf.animations, act.clip);
    if (!clip) return;
    const next = mixer.clipAction(clip);
    const last = playing.current?.action ?? null;
    next.timeScale = act.speed ?? 1;
    // Same loop at a new pace: carry on rather than start over.
    if (last === next && !act.once) return;
    next.reset();
    next.setLoop(act.once ? THREE.LoopOnce : THREE.LoopRepeat, Infinity);
    next.clampWhenFinished = true;
    // Keep the table from breathing in step.
    if (!act.once) next.time = (seat.seat * 0.31) % clip.duration;
    next.play();
    if (last && last !== next) next.crossFadeFrom(last, 0.28, false);
    playing.current = { action: next, stopAt: act.once && act.hold ? act.hold * clip.duration : null };
  }, [champion, gltf.animations, mixer, seat.mood, seat.seat]);

  useEffect(
    () => () => {
      mixer.stopAllAction();
      mixer.uncacheRoot(model);
    },
    [mixer, model],
  );

  useFrame(({ clock }, dt) => {
    const step = Math.min(dt, 0.05);
    const now = playing.current;
    if (now && now.stopAt !== null && now.action.time >= now.stopAt) now.action.paused = true;
    mixer.update(step);
    if (!head) return;
    // The clip has just written the head's pose; lean the look on top of it.
    const t = clock.elapsedTime + seat.seat * 1.9;
    const want = champion ? REST : gaze(seat.mood, t);
    const l = look.current;
    l.pitch = THREE.MathUtils.damp(l.pitch, want.pitch, 6, step);
    l.yaw = THREE.MathUtils.damp(l.yaw, want.yaw, 5, step);
    l.roll = THREE.MathUtils.damp(l.roll, want.roll, 5, step);
    head.rotateX(l.pitch);
    head.rotateY(l.yaw);
    head.rotateZ(l.roll);
    if (!tip) return;
    head.updateWorldMatrix(true, false);
    HEAD_TOP[seat.seat] = head.localToWorld(top.copy(tip));
  });

  return <primitive object={model} scale={who.scale} position={[0, STOOL, 0]} />;
}

const LEATHER = new THREE.MeshStandardMaterial({ color: "#5a1f1c", roughness: 0.55 });
const STEEL = new THREE.MeshStandardMaterial({ color: "#3a3532", metalness: 0.9, roughness: 0.4 });
const BRASS = new THREE.MeshStandardMaterial({ color: "#c9983f", metalness: 1, roughness: 0.3 });

/** Same pattern as the stools at the bar, cut down to standing height. */
function Stool() {
  return (
    <group>
      <mesh position={[0, STOOL - 0.055, 0]} material={LEATHER} castShadow receiveShadow>
        <cylinderGeometry args={[0.36, 0.33, 0.11, 32]} />
      </mesh>
      <mesh position={[0, STOOL - 0.125, 0]} material={BRASS}>
        <cylinderGeometry args={[0.34, 0.34, 0.03, 32]} />
      </mesh>
      <mesh position={[0, (STOOL - 0.14) / 2, 0]} material={STEEL}>
        <cylinderGeometry args={[0.04, 0.04, STOOL - 0.14, 12]} />
      </mesh>
      <mesh position={[0, 0.26, 0]} rotation={[Math.PI / 2, 0, 0]} material={BRASS}>
        <torusGeometry args={[0.22, 0.014, 8, 28]} />
      </mesh>
      <mesh position={[0, 0.02, 0]} material={STEEL}>
        <cylinderGeometry args={[0.26, 0.3, 0.04, 28]} />
      </mesh>
    </group>
  );
}

export function Mascot({ seat, champion, onSelect }: MascotProps) {
  const angle = SEAT_ANGLES[seat.seat];
  const spot = onArc(angle, AGENT_RADIUS);

  return (
    <group
      position={[spot.x, 0, spot.z]}
      // Turned mostly toward the table, a little toward the viewer.
      rotation={[0, -angle * 0.75, 0]}
      onClick={(e) => {
        e.stopPropagation();
        onSelect(seat.seat);
      }}
      onPointerOver={() => (document.body.style.cursor = "pointer")}
      onPointerOut={() => (document.body.style.cursor = "")}
    >
      <Stool />
      <Suspense fallback={null}>
        <Figure seat={seat} champion={champion} />
      </Suspense>
      <Anchor id={`plate-${seat.seat}`} position={[0, 1.3, 0.5]} />
      <Bankroll chips={seat.chips} color={seat.color} position={[0, TABLE_Y + 0.012, 0.86]} />
    </group>
  );
}

for (const kind of Object.keys(CAST) as Kind[]) useGLTF.preload(url(CAST[kind]));
