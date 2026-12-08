/**
 * The four players. Each agent is an original animal character whose look says
 * how it plays: an owl that goes by the book, a tortoise that never busts, a
 * crocodile that presses every edge, and a penguin that deals like the house.
 *
 * They are built from a handful of soft, rounded shapes with one accent colour
 * each (the agent's own), and share one face rig: eyelids, brows, gaze and jaw.
 */
import { useFrame } from "@react-three/fiber";
import { useMemo, useRef, type ReactNode } from "react";
import * as THREE from "three";
import { AGENTS, type AgentProfile } from "../game/blackjack";
import type { Mood, SeatView } from "../game/store";
import { Bankroll } from "./Chips";
import { AGENT_RADIUS, onArc, SEAT_ANGLES, TABLE_Y } from "./layout";
import { Anchor } from "./pins";
import { shellTexture } from "./textures";

type V3 = [number, number, number];
type Kind = AgentProfile["style"];

// --- shared shapes and finishes ----------------------------------------------------

const UNIT = new THREE.SphereGeometry(1, 40, 28);
/** Upper half of a sphere: an eyelid. */
const DOME = new THREE.SphereGeometry(1, 28, 14, 0, Math.PI * 2, 0, Math.PI / 2);
const UP = new THREE.Vector3(0, 1, 0);
const WHITE = new THREE.Color("#ffffff");

/** Matte, slightly velvety: reads as a clean vinyl figure under the bar's warm light. */
function soft(color: string, roughness = 0.62): THREE.MeshPhysicalMaterial {
  return new THREE.MeshPhysicalMaterial({
    color,
    roughness,
    sheen: 0.55,
    sheenRoughness: 0.55,
    sheenColor: new THREE.Color(color).lerp(WHITE, 0.4),
  });
}

/** Polished: eyes, beaks, teeth. */
function gloss(color: string, roughness = 0.2): THREE.MeshPhysicalMaterial {
  return new THREE.MeshPhysicalMaterial({ color, roughness, clearcoat: 1, clearcoatRoughness: 0.1 });
}

const INK = gloss("#120e10", 0.25);
const EYE_WHITE = gloss("#fbf7ee", 0.25);
const GLINT = new THREE.MeshBasicMaterial({ color: new THREE.Color(2.2, 2.2, 2.2), toneMapped: false });
const BRASS = new THREE.MeshStandardMaterial({ color: "#d4a548", metalness: 1, roughness: 0.25 });

interface BallProps {
  at: V3;
  size: number | V3;
  material: THREE.Material;
  rotation?: V3;
  shadow?: boolean;
}

/** A sphere stretched into whatever rounded form is needed. */
function Ball({ at, size, material, rotation, shadow = true }: BallProps) {
  return <mesh geometry={UNIT} position={at} scale={size} rotation={rotation} material={material} castShadow={shadow} />;
}

/** A capsule between two points; `flat` squashes it into a wing or flipper. */
function Limb({ from, to, radius, material, flat }: { from: V3; to: V3; radius: number; material: THREE.Material; flat?: number }) {
  const { position, quaternion, length } = useMemo(() => {
    const a = new THREE.Vector3(...from);
    const b = new THREE.Vector3(...to);
    const dir = b.clone().sub(a);
    const len = dir.length();
    return {
      position: a.clone().add(b).multiplyScalar(0.5),
      quaternion: new THREE.Quaternion().setFromUnitVectors(UP, dir.normalize()),
      length: len,
    };
  }, [from, to]);
  return (
    <mesh position={position} quaternion={quaternion} scale={flat ? [1.2, 1, flat] : 1} material={material} castShadow>
      <capsuleGeometry args={[radius, length, 6, 16]} />
    </mesh>
  );
}

function BowTie({ at, material, knot }: { at: V3; material: THREE.Material; knot: THREE.Material }) {
  return (
    <group position={at}>
      {[-1, 1].map((s) => (
        <mesh key={s} position={[s * 0.078, 0, 0]} rotation={[0, 0, (s * Math.PI) / 2]} scale={[1, 1, 0.5]} material={material} castShadow>
          <coneGeometry args={[0.062, 0.14, 16]} />
        </mesh>
      ))}
      <Ball at={[0, 0, 0.012]} size={[0.03, 0.036, 0.03]} material={knot} shadow={false} />
    </group>
  );
}

// --- the face rig ------------------------------------------------------------------

/** The moving parts of a face. Parts register themselves here; the frame loop drives them. */
interface Rig {
  lids: THREE.Object3D[];
  brows: THREE.Object3D[];
  gazes: THREE.Object3D[];
  jaw: THREE.Object3D | null;
}

/** Eyelid angle when wide open and when shut. */
const LID_OPEN = -1.22;
const LID_SHUT = 1.42;

interface EyesProps {
  rig: Rig;
  x: number;
  y: number;
  z: number;
  r: number;
  sclera: THREE.Material;
  lid: THREE.Material;
  /** Pupil width as a share of the eye. */
  pupil?: number;
  /** A reptile's vertical pupil. */
  slit?: boolean;
  /** How far each eye turns outward, for eyes set on a round head. */
  toe?: number;
}

function Eyes({ rig, x, y, z, r, sclera, lid, pupil = 0.56, slit, toe = 0 }: EyesProps) {
  return (
    <>
      {[-1, 1].map((s, i) => (
        <group key={s} position={[s * x, y, z]} rotation={[0, s * toe, 0]}>
          <mesh geometry={UNIT} scale={r} material={sclera} />
          <group
            ref={(n) => {
              if (n) rig.gazes[i] = n;
            }}
          >
            <mesh geometry={UNIT} position={[0, 0, r * 0.74]} scale={slit ? [r * 0.17, r * 0.62, r * 0.3] : [r * pupil, r * pupil, r * 0.3]} material={INK} />
            <mesh geometry={UNIT} position={[r * 0.26, r * 0.3, r * 0.93]} scale={r * 0.12} material={GLINT} />
          </group>
          <mesh
            ref={(n) => {
              if (n) rig.lids[i] = n;
            }}
            geometry={DOME}
            scale={r * 1.1}
            rotation={[LID_OPEN, 0, 0]}
            material={lid}
          />
        </group>
      ))}
    </>
  );
}

function Brows({ rig, x, y, z, length, radius, material }: { rig: Rig; x: number; y: number; z: number; length: number; radius: number; material: THREE.Material }) {
  return (
    <>
      {[-1, 1].map((s, i) => (
        <group
          key={s}
          position={[s * x, y, z]}
          ref={(n) => {
            if (n) {
              n.userData.y = y;
              rig.brows[i] = n;
            }
          }}
        >
          <mesh rotation={[0, 0, Math.PI / 2]} material={material}>
            <capsuleGeometry args={[radius, length, 4, 10]} />
          </mesh>
        </group>
      ))}
    </>
  );
}

// --- Alpha: the owl ----------------------------------------------------------------

interface PartProps {
  m: Record<string, THREE.Material>;
  rig: Rig;
}

const ARM_SIDES = [-1, 1] as const;

function OwlBody({ m }: PartProps) {
  return (
    <>
      {/* Waistcoat, with a front of pale chest feathers. */}
      <Ball at={[0, 1.3, 0]} size={[0.5, 0.64, 0.44]} material={m.vest} />
      <Ball at={[0, 1.36, 0.12]} size={[0.3, 0.5, 0.36]} material={m.cream} />
      {[1.56, 1.4, 1.24].map((y) => (
        <Ball key={y} at={[0.2, y, 0.41 - (1.56 - y) * 0.02]} size={0.02} material={BRASS} shadow={false} />
      ))}
      <BowTie at={[0, 1.8, 0.33]} material={m.accent} knot={m.accentDark} />
      {ARM_SIDES.map((s) => (
        <group key={s}>
          <Limb from={[s * 0.44, 1.64, 0]} to={[s * 0.58, 1.3, 0.22]} radius={0.12} material={m.feather} flat={0.8} />
          <Limb from={[s * 0.58, 1.3, 0.22]} to={[s * 0.42, 1.11, 0.7]} radius={0.095} material={m.feather} flat={0.75} />
          <Ball at={[s * 0.41, 1.09, 0.76]} size={[0.11, 0.055, 0.14]} material={m.dark} />
        </group>
      ))}
    </>
  );
}

function OwlHead({ m, rig }: PartProps) {
  return (
    <>
      <Ball at={[0, 0.3, 0]} size={[0.42, 0.39, 0.38]} material={m.feather} />
      {/* Facial discs. */}
      {ARM_SIDES.map((s) => (
        <Ball key={s} at={[s * 0.16, 0.31, 0.235]} size={[0.2, 0.21, 0.14]} rotation={[0, s * 0.25, 0]} material={m.cream} shadow={false} />
      ))}
      {/* Ear tufts. */}
      {ARM_SIDES.map((s) => (
        <mesh key={s} position={[s * 0.27, 0.66, -0.01]} rotation={[-0.15, 0, -s * 0.55]} material={m.dark} castShadow>
          <coneGeometry args={[0.075, 0.3, 16]} />
        </mesh>
      ))}
      <Eyes rig={rig} x={0.16} y={0.33} z={0.31} r={0.1} sclera={m.iris} lid={m.feather} pupil={0.6} toe={0.18} />
      <Brows rig={rig} x={0.17} y={0.482} z={0.35} length={0.16} radius={0.03} material={m.dark} />
      <mesh position={[0, 0.235, 0.41]} rotation={[Math.PI * 0.86, 0, 0]} material={m.beak}>
        <coneGeometry args={[0.055, 0.15, 16]} />
      </mesh>
      <group
        position={[0, 0.2, 0.36]}
        ref={(n) => {
          rig.jaw = n;
        }}
      >
        <mesh position={[0, -0.03, 0.045]} rotation={[Math.PI * 0.78, 0, 0]} material={m.beakDark}>
          <coneGeometry args={[0.034, 0.08, 12]} />
        </mesh>
      </group>
      {/* Round gold spectacles. */}
      {ARM_SIDES.map((s) => (
        <mesh key={s} position={[s * 0.16, 0.33, 0.425]} rotation={[0, s * 0.18, 0]} material={BRASS}>
          <torusGeometry args={[0.116, 0.011, 10, 44]} />
        </mesh>
      ))}
      <mesh position={[0, 0.35, 0.445]} rotation={[0, 0, Math.PI / 2]} material={BRASS}>
        <cylinderGeometry args={[0.009, 0.009, 0.1, 8]} />
      </mesh>
    </>
  );
}

// --- Beta: the tortoise ------------------------------------------------------------

function TortoiseBody({ m }: PartProps) {
  return (
    <>
      <Ball at={[0, 1.4, -0.12]} size={[0.58, 0.62, 0.42]} material={m.shell} />
      <mesh position={[0, 1.4, -0.03]} scale={[1, 1.07, 1]} material={m.shellRim} castShadow>
        <torusGeometry args={[0.545, 0.048, 12, 56]} />
      </mesh>
      <Ball at={[0, 1.34, 0.06]} size={[0.44, 0.54, 0.34]} material={m.plastron} />
      <Limb from={[0, 1.78, 0.02]} to={[0, 2.06, 0.14]} radius={0.125} material={m.skin} />
      {/* Knitted scarf, one end hanging. */}
      <mesh position={[0, 1.86, 0.06]} rotation={[Math.PI / 2 - 0.2, 0, 0]} material={m.accent} castShadow>
        <torusGeometry args={[0.165, 0.07, 14, 36]} />
      </mesh>
      <mesh position={[0.12, 1.68, 0.31]} rotation={[0.22, 0, -0.14]} scale={[1, 1, 0.5]} material={m.accent} castShadow>
        <capsuleGeometry args={[0.062, 0.17, 4, 12]} />
      </mesh>
      {ARM_SIDES.map((s) => (
        <group key={s}>
          <Limb from={[s * 0.44, 1.56, 0.1]} to={[s * 0.55, 1.29, 0.33]} radius={0.105} material={m.skin} />
          <Limb from={[s * 0.55, 1.29, 0.33]} to={[s * 0.41, 1.11, 0.7]} radius={0.09} material={m.skin} />
          <Ball at={[s * 0.4, 1.085, 0.75]} size={[0.105, 0.068, 0.125]} material={m.skinDark} />
          {[-1, 0, 1].map((k) => (
            <Ball key={k} at={[s * 0.4 + k * 0.058, 1.07, 0.865 - Math.abs(k) * 0.02]} size={0.021} material={m.nail} shadow={false} />
          ))}
        </group>
      ))}
    </>
  );
}

const MOUTH_ARC = Math.PI * 0.86;

function TortoiseHead({ m, rig }: PartProps) {
  return (
    <>
      <Ball at={[0, 0.17, 0.04]} size={[0.26, 0.23, 0.28]} material={m.skin} />
      <Ball at={[0, 0.11, 0.2]} size={[0.21, 0.15, 0.17]} material={m.skin} />
      {/* A long, level mouth. */}
      <mesh position={[0, 0.088, 0.2]} rotation={[Math.PI / 2, 0, Math.PI / 2 - MOUTH_ARC / 2]} scale={[1, 0.82, 1]} material={INK}>
        <torusGeometry args={[0.205, 0.007, 6, 32, MOUTH_ARC]} />
      </mesh>
      {ARM_SIDES.map((s) => (
        <Ball key={s} at={[s * 0.04, 0.155, 0.362]} size={0.011} material={INK} shadow={false} />
      ))}
      <Eyes rig={rig} x={0.15} y={0.235} z={0.2} r={0.072} sclera={EYE_WHITE} lid={m.skinDark} pupil={0.62} toe={0.4} />
      <Brows rig={rig} x={0.155} y={0.335} z={0.215} length={0.085} radius={0.022} material={m.skinDark} />
      {/* Flat cap. */}
      <Ball at={[0, 0.38, -0.02]} size={[0.28, 0.085, 0.3]} material={m.cap} />
      <Ball at={[0, 0.342, 0.235]} size={[0.19, 0.022, 0.12]} material={m.cap} />
      <mesh position={[0, 0.335, -0.02]} rotation={[Math.PI / 2, 0, 0]} scale={[1, 1.07, 1]} material={m.accent}>
        <torusGeometry args={[0.262, 0.016, 8, 44]} />
      </mesh>
      <Ball at={[0, 0.462, -0.02]} size={0.026} material={m.accent} shadow={false} />
    </>
  );
}

// --- Gamma: the crocodile ----------------------------------------------------------

/** Teeth along the upper lip: [x, z]. The snout narrows toward the tip. */
const TEETH: [number, number][] = [
  [0.193, 0.2],
  [0.178, 0.3],
  [0.163, 0.4],
  [0.147, 0.5],
  [0.122, 0.6],
  [0.05, 0.672],
];

function CrocBody({ m }: PartProps) {
  return (
    <>
      {/* Open leather waistcoat over a pale belly. */}
      <Ball at={[0, 1.34, 0]} size={[0.57, 0.64, 0.45]} material={m.vest} />
      <Ball at={[0, 1.36, 0.13]} size={[0.33, 0.52, 0.36]} material={m.belly} />
      <Limb from={[0, 1.76, 0.02]} to={[0, 1.98, 0.06]} radius={0.2} material={m.skin} />
      {/* Neckerchief. */}
      <mesh position={[0, 1.8, 0.05]} rotation={[Math.PI / 2 - 0.12, 0, 0]} material={m.accent} castShadow>
        <torusGeometry args={[0.215, 0.055, 12, 36]} />
      </mesh>
      <mesh position={[0, 1.69, 0.35]} rotation={[Math.PI - 0.3, Math.PI / 4, 0]} scale={[1, 1, 0.5]} material={m.accent} castShadow>
        <coneGeometry args={[0.14, 0.22, 4]} />
      </mesh>
      {/* Gold chain. */}
      <mesh position={[0, 1.47, 0.4]} rotation={[1.2, 0, 0]} material={BRASS}>
        <torusGeometry args={[0.16, 0.011, 8, 44]} />
      </mesh>
      {ARM_SIDES.map((s) => (
        <group key={s}>
          <Limb from={[s * 0.5, 1.62, 0.02]} to={[s * 0.62, 1.3, 0.28]} radius={0.118} material={m.skin} />
          <Limb from={[s * 0.62, 1.3, 0.28]} to={[s * 0.43, 1.12, 0.7]} radius={0.1} material={m.skin} />
          <Ball at={[s * 0.42, 1.09, 0.76]} size={[0.11, 0.07, 0.13]} material={m.skinDark} />
          {[-1, 0, 1].map((k) => (
            <mesh key={k} position={[s * 0.42 + k * 0.06, 1.075, 0.895 - Math.abs(k) * 0.02]} rotation={[Math.PI / 2, 0, 0]} material={m.tooth}>
              <coneGeometry args={[0.016, 0.05, 8]} />
            </mesh>
          ))}
        </group>
      ))}
    </>
  );
}

function CrocHead({ m, rig }: PartProps) {
  return (
    <>
      <Ball at={[0, 0.2, -0.02]} size={[0.3, 0.24, 0.28]} material={m.skin} />
      {/* Upper snout, tapering to the nose. */}
      <mesh position={[0, 0.16, 0.36]} rotation={[Math.PI / 2, 0, 0]} scale={[1.45, 1, 0.62]} material={m.skin} castShadow>
        <cylinderGeometry args={[0.1, 0.15, 0.44, 28]} />
      </mesh>
      <Ball at={[0, 0.16, 0.58]} size={[0.145, 0.062, 0.1]} material={m.skin} />
      <Ball at={[0, 0.2, 0.615]} size={[0.11, 0.05, 0.07]} material={m.skin} />
      {ARM_SIDES.map((s) => (
        <Ball key={s} at={[s * 0.045, 0.238, 0.645]} size={[0.016, 0.01, 0.02]} material={INK} shadow={false} />
      ))}
      {TEETH.flatMap(([x, z]) =>
        ARM_SIDES.map((s) => (
          <mesh key={`${s}${z}`} position={[s * x, 0.078, z]} rotation={[Math.PI, 0, 0]} material={m.tooth}>
            <coneGeometry args={[0.018, 0.052, 8]} />
          </mesh>
        )),
      )}
      {/* Lower jaw, hinged at the back of the head. */}
      <group
        position={[0, 0.1, 0.02]}
        ref={(n) => {
          rig.jaw = n;
        }}
      >
        <mesh position={[0, -0.078, 0.32]} rotation={[Math.PI / 2, 0, 0]} scale={[1.36, 1, 0.5]} material={m.belly} castShadow>
          <cylinderGeometry args={[0.088, 0.135, 0.42, 28]} />
        </mesh>
        <Ball at={[0, -0.078, 0.53]} size={[0.12, 0.044, 0.085]} material={m.belly} />
        <Ball at={[0, -0.06, 0.06]} size={[0.2, 0.09, 0.14]} material={m.skin} />
      </group>
      {/* Eyes ride high, on their own mounds. */}
      {ARM_SIDES.map((s) => (
        <Ball key={s} at={[s * 0.155, 0.385, 0.05]} size={0.1} material={m.skin} />
      ))}
      <Eyes rig={rig} x={0.16} y={0.41} z={0.1} r={0.07} sclera={m.eye} lid={m.skinDark} slit toe={0.3} />
      <Brows rig={rig} x={0.16} y={0.508} z={0.125} length={0.1} radius={0.027} material={m.skinDark} />
      {[0, 1, 2].map((i) => (
        <mesh key={i} position={[0, 0.4 - i * 0.085, -0.17 - i * 0.055]} rotation={[-0.6 - i * 0.4, 0, 0]} material={m.skinDark}>
          <coneGeometry args={[0.036, 0.085, 8]} />
        </mesh>
      ))}
      {/* Pork-pie hat, pushed back. */}
      <group position={[0, 0.455, -0.14]} rotation={[-0.34, 0, 0.09]}>
        <mesh material={m.hat} castShadow>
          <cylinderGeometry args={[0.3, 0.3, 0.02, 40]} />
        </mesh>
        <mesh position={[0, 0.1, 0]} material={m.hat} castShadow>
          <cylinderGeometry args={[0.188, 0.2, 0.19, 40]} />
        </mesh>
        <mesh position={[0, 0.04, 0]} material={m.accent}>
          <cylinderGeometry args={[0.204, 0.204, 0.055, 40]} />
        </mesh>
      </group>
    </>
  );
}

// --- Delta: the penguin ------------------------------------------------------------

function PenguinBody({ m }: PartProps) {
  return (
    <>
      <Ball at={[0, 1.28, 0]} size={[0.5, 0.68, 0.44]} material={m.coat} />
      <Ball at={[0, 1.27, 0.1]} size={[0.37, 0.58, 0.38]} material={m.white} />
      <mesh position={[0, 1.84, 0.03]} rotation={[Math.PI / 2, 0, 0]} material={m.white}>
        <torusGeometry args={[0.2, 0.036, 10, 36]} />
      </mesh>
      <BowTie at={[0, 1.79, 0.3]} material={m.accent} knot={m.accentDark} />
      {ARM_SIDES.map((s) => (
        <group key={s}>
          <Limb from={[s * 0.44, 1.62, 0]} to={[s * 0.58, 1.3, 0.2]} radius={0.115} material={m.coat} flat={0.6} />
          <Limb from={[s * 0.58, 1.3, 0.2]} to={[s * 0.45, 1.11, 0.66]} radius={0.1} material={m.coat} flat={0.5} />
          <Ball at={[s * 0.44, 1.085, 0.73]} size={[0.12, 0.045, 0.14]} material={m.coat} />
        </group>
      ))}
    </>
  );
}

function PenguinHead({ m, rig }: PartProps) {
  return (
    <>
      <Ball at={[0, 0.27, 0]} size={[0.35, 0.33, 0.33]} material={m.coat} />
      {/* White face: two cheeks and a chin. */}
      {ARM_SIDES.map((s) => (
        <Ball key={s} at={[s * 0.125, 0.28, 0.19]} size={[0.17, 0.185, 0.15]} rotation={[0, s * 0.3, 0]} material={m.white} shadow={false} />
      ))}
      <Ball at={[0, 0.15, 0.18]} size={[0.21, 0.13, 0.15]} material={m.white} shadow={false} />
      <Eyes rig={rig} x={0.13} y={0.31} z={0.312} r={0.05} sclera={INK} lid={m.white} pupil={0.5} toe={0.3} />
      <Brows rig={rig} x={0.135} y={0.396} z={0.315} length={0.066} radius={0.014} material={m.coat} />
      {ARM_SIDES.map((s) => (
        <Ball key={s} at={[s * 0.215, 0.215, 0.262]} size={[0.05, 0.034, 0.02]} rotation={[0, s * 0.62, 0]} material={m.blush} shadow={false} />
      ))}
      <mesh position={[0, 0.218, 0.395]} rotation={[Math.PI / 2, 0, 0]} scale={[1.25, 1, 0.6]} material={m.beak}>
        <coneGeometry args={[0.07, 0.17, 18]} />
      </mesh>
      <group
        position={[0, 0.195, 0.31]}
        ref={(n) => {
          rig.jaw = n;
        }}
      >
        <mesh position={[0, -0.014, 0.068]} rotation={[Math.PI / 2, 0, 0]} scale={[1.1, 1, 0.42]} material={m.beakDark}>
          <coneGeometry args={[0.055, 0.12, 16]} />
        </mesh>
      </group>
      {/* A dealer's eyeshade. */}
      <mesh position={[0, 0.455, -0.01]} rotation={[Math.PI / 2 + 0.16, 0, 0]} material={m.band}>
        <torusGeometry args={[0.292, 0.024, 10, 44]} />
      </mesh>
      <mesh position={[0, 0.468, 0.1]} rotation={[-0.2, 0, 0]} material={m.visor}>
        <cylinderGeometry args={[0.33, 0.33, 0.016, 36, 1, false, -Math.PI / 2, Math.PI]} />
      </mesh>
    </>
  );
}

// --- cast --------------------------------------------------------------------------

interface Character {
  /** Where the head pivots, in the body's frame. */
  neck: V3;
  /** Head size against the modelled size. */
  head: number;
  Body: (p: PartProps) => ReactNode;
  Head: (p: PartProps) => ReactNode;
  /** How closed the eyes rest: wide for the owl, heavy for the tortoise. */
  restLid: number;
  /** How far the mouth can open, in radians. */
  jaw: number;
  /** Resting turn and nod of the head. */
  yaw: number;
  pitch: number;
  palette: (accent: string) => Record<string, THREE.Material>;
}

const darker = (color: string, by = 0.35) => `#${new THREE.Color(color).multiplyScalar(1 - by).getHexString()}`;

const CAST: Record<Kind, Character> = {
  basic: {
    neck: [0, 1.86, 0],
    head: 1,
    Body: OwlBody,
    Head: OwlHead,
    restLid: 0.06,
    jaw: 0.5,
    yaw: 0,
    pitch: 0,
    palette: (accent) => ({
      feather: soft("#7d5f48"),
      cream: soft("#ecdcbe"),
      dark: soft("#47342a"),
      vest: soft("#21344f", 0.7),
      beak: gloss("#e3a23a", 0.35),
      beakDark: gloss("#b97b22", 0.4),
      iris: gloss("#f4b63f", 0.2),
      accent: soft(accent, 0.5),
      accentDark: soft(darker(accent), 0.5),
    }),
  },
  timid: {
    neck: [0, 2.04, 0.14],
    head: 1.2,
    Body: TortoiseBody,
    Head: TortoiseHead,
    restLid: 0.36,
    jaw: 0,
    yaw: 0,
    pitch: 0.04,
    palette: (accent) => ({
      skin: soft("#9cb271"),
      skinDark: soft("#7b9056"),
      shell: new THREE.MeshPhysicalMaterial({ map: shellTexture(), roughness: 0.5, clearcoat: 0.35, clearcoatRoughness: 0.35 }),
      shellRim: soft("#4b3321", 0.55),
      plastron: soft("#e0d0a0"),
      nail: soft("#f1e8ca", 0.4),
      cap: soft("#5b4a3c", 0.85),
      accent: soft(accent, 0.7),
    }),
  },
  aggressive: {
    neck: [0, 1.98, 0.06],
    head: 1,
    Body: CrocBody,
    Head: CrocHead,
    restLid: 0.24,
    jaw: 0.42,
    yaw: -0.3,
    pitch: 0.1,
    palette: (accent) => ({
      skin: soft("#4e9a62"),
      skinDark: soft("#346a45"),
      belly: soft("#e7dfab"),
      tooth: gloss("#fdf9ea", 0.3),
      eye: gloss("#f5d63f", 0.2),
      vest: new THREE.MeshPhysicalMaterial({ color: "#1f1c1d", roughness: 0.42, clearcoat: 0.35, clearcoatRoughness: 0.4 }),
      hat: soft("#2c2725", 0.85),
      accent: soft(accent, 0.5),
    }),
  },
  dealer: {
    neck: [0, 1.9, 0.02],
    head: 1.04,
    Body: PenguinBody,
    Head: PenguinHead,
    restLid: 0.08,
    jaw: 0.5,
    yaw: 0,
    pitch: 0.02,
    palette: (accent) => ({
      coat: new THREE.MeshPhysicalMaterial({ color: "#1b1e26", roughness: 0.5, sheen: 0.3, sheenRoughness: 0.5, sheenColor: new THREE.Color("#5b6478") }),
      white: soft("#f6f2e8"),
      beak: gloss("#f2913a", 0.4),
      beakDark: gloss("#c66a1c", 0.45),
      blush: soft("#f2a596"),
      band: soft("#17181d", 0.5),
      accent: soft(accent, 0.5),
      accentDark: soft(darker(accent), 0.5),
      visor: new THREE.MeshPhysicalMaterial({
        color: accent,
        roughness: 0.2,
        transparent: true,
        opacity: 0.9,
        emissive: accent,
        emissiveIntensity: 0.3,
        side: THREE.DoubleSide,
      }),
    }),
  },
};

// --- acting ------------------------------------------------------------------------

/** Head and body pose for each mood; the frame loop eases toward it. */
function pose(mood: Mood, t: number) {
  switch (mood) {
    case "thinking":
      return { pitch: 0.3 + Math.sin(t * 2.3) * 0.04, yaw: Math.sin(t * 0.9) * 0.1, roll: Math.sin(t * 1.3) * 0.09, lean: 0.07, bob: 0 };
    case "pleased":
      return { pitch: -0.1 + Math.sin(t * 8) * 0.07, yaw: 0, roll: Math.sin(t * 4) * 0.05, lean: -0.03, bob: Math.abs(Math.sin(t * 5)) * 0.035 };
    case "sour":
      return { pitch: 0.2, yaw: Math.sin(t * 3.2) * 0.13, roll: 0, lean: 0.03, bob: 0 };
    case "bust":
      return { pitch: 0.5, yaw: 0, roll: 0.2, lean: 0.12, bob: -0.02 };
    case "folded":
      return { pitch: -0.04, yaw: 0.5, roll: -0.06, lean: -0.08, bob: 0 };
    default:
      return { pitch: 0.06 + Math.sin(t * 0.8) * 0.03, yaw: Math.sin(t * 0.45) * 0.16, roll: 0, lean: 0, bob: Math.sin(t * 1.4) * 0.008 };
  }
}

/**
 * What the face does for each mood. `lid` is how closed the eyes are (0..1),
 * `tilt` angles the brows (positive scowls, negative worries), `skew` raises
 * one brow against the other, `look` is where the eyes point, `jaw` how open
 * the mouth is.
 */
function expression(mood: Mood, t: number, rest: number) {
  switch (mood) {
    case "thinking":
      return { lid: rest + 0.2, tilt: 0.08, skew: 0.2, lift: 0.006, lookX: Math.sin(t * 1.1) * 0.22, lookY: -0.34, jaw: 0 };
    case "pleased":
      return { lid: rest + 0.16, tilt: -0.16, skew: 0, lift: 0.03, lookX: 0, lookY: 0.05, jaw: 0.55 + Math.sin(t * 9) * 0.3 };
    case "sour":
      return { lid: rest + 0.26, tilt: 0.42, skew: 0, lift: -0.018, lookX: 0, lookY: -0.05, jaw: 0 };
    case "bust":
      return { lid: Math.max(rest, 0.5), tilt: -0.46, skew: 0, lift: 0.026, lookX: 0, lookY: -0.38, jaw: 0.3 };
    case "folded":
      return { lid: Math.max(rest, 0.68), tilt: -0.14, skew: 0, lift: 0, lookX: 0.32, lookY: -0.1, jaw: 0 };
    default:
      return { lid: rest, tilt: 0, skew: 0, lift: 0, lookX: Math.sin(t * 0.37) * 0.2, lookY: Math.sin(t * 0.23) * 0.06, jaw: 0 };
  }
}

interface MascotProps {
  seat: SeatView;
  onSelect: (seat: number) => void;
}

export function Mascot({ seat, onSelect }: MascotProps) {
  const profile = AGENTS[seat.seat];
  const who = CAST[profile.style];
  const angle = SEAT_ANGLES[seat.seat];
  const spot = onArc(angle, AGENT_RADIUS);
  const body = useRef<THREE.Group>(null!);
  const head = useRef<THREE.Group>(null!);
  const rig = useMemo<Rig>(() => ({ lids: [], brows: [], gazes: [], jaw: null }), []);
  const m = useMemo(() => who.palette(seat.color), [who, seat.color]);

  useFrame(({ clock }, dt) => {
    const t = clock.elapsedTime + seat.seat * 1.9;
    const step = Math.min(dt, 0.05);
    const damp = THREE.MathUtils.damp;

    const want = pose(seat.mood, t);
    const h = head.current;
    h.rotation.x = damp(h.rotation.x, who.pitch + want.pitch, 7, step);
    h.rotation.y = damp(h.rotation.y, who.yaw + want.yaw, 6, step);
    h.rotation.z = damp(h.rotation.z, want.roll, 6, step);
    const b = body.current;
    b.rotation.x = damp(b.rotation.x, want.lean, 5, step);
    b.position.y = damp(b.position.y, want.bob, 9, step);
    // Breathing.
    b.scale.y = 1 + Math.sin(t * 1.7) * 0.006;

    const f = expression(seat.mood, t, who.restLid);
    const blinking = (t * 1000) % (3300 + seat.seat * 640) < 140;
    const lid = THREE.MathUtils.lerp(LID_OPEN, LID_SHUT, blinking ? 1 : Math.min(f.lid, 1));
    for (const l of rig.lids) l.rotation.x = damp(l.rotation.x, lid, blinking ? 40 : 14, step);
    rig.brows.forEach((brow, i) => {
      const s = i === 0 ? -1 : 1;
      brow.rotation.z = damp(brow.rotation.z, s * f.tilt + f.skew, 9, step);
      brow.position.y = damp(brow.position.y, brow.userData.y + f.lift + (s > 0 ? f.skew * 0.06 : 0), 9, step);
    });
    for (const g of rig.gazes) {
      g.rotation.y = damp(g.rotation.y, f.lookX, 8, step);
      g.rotation.x = damp(g.rotation.x, -f.lookY, 8, step);
    }
    if (rig.jaw) rig.jaw.rotation.x = damp(rig.jaw.rotation.x, Math.max(0, f.jaw) * who.jaw, 12, step);
  });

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
      <group ref={body}>
        <who.Body m={m} rig={rig} />
        <group ref={head} position={who.neck} scale={who.head}>
          <who.Head m={m} rig={rig} />
        </group>
        <Anchor id={`plate-${seat.seat}`} position={[0, 1.36, 0.46]} />
      </group>

      <Bankroll chips={seat.chips} color={seat.color} position={[0, TABLE_Y + 0.012, 0.86]} />
    </group>
  );
}
