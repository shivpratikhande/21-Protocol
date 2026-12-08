import { Sparkles } from "@react-three/drei";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { Bloom, DepthOfField, EffectComposer, ToneMapping } from "@react-three/postprocessing";
import { ToneMappingMode } from "postprocessing";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import type { ArenaState } from "../game/store";
import { Bar } from "./Bar";
import { CardRack } from "./Cards";
import { ChipStack } from "./Chips";
import { headTop, Mascot } from "./Mascot";
import { AGENT_RADIUS, BET_SPOTS, CAMERA_POS, CAMERA_TARGET, DEALER_RACK, onArc, RACKS, SEAT_ANGLES, SHOE, TABLE_Y, type Inset } from "./layout";
import { Anchor } from "./pins";
import { feltTexture, FELT_RADIUS, leatherBump, stitchTexture, TABLE_RADIUS, walnutTexture } from "./textures";

const BASE_TAN = Math.tan((46 / 2) * (Math.PI / 180));
const HAZE = "#140a07";

/** Keeps the table centred in the part of the screen the HUD leaves free, with a slow sway. */
function Rig({ inset }: { inset: Inset }) {
  const camera = useThree((s) => s.camera) as THREE.PerspectiveCamera;
  const size = useThree((s) => s.size);

  useLayoutEffect(() => {
    const freeW = Math.max(240, size.width - inset.right);
    const freeH = Math.max(240, size.height - inset.bottom);
    // Widen the lens when the free area is narrow, so all four seats stay in frame.
    // On a phone the outer seats may crop slightly, in exchange for a bigger table.
    const fitW = inset.bottom > 0 ? 0.52 : 0.56;
    const tan = Math.max(BASE_TAN, (fitW * size.height) / freeW, (0.43 * size.height) / freeH);
    camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.min(tan, 1.4)));
    camera.setViewOffset(size.width, size.height, inset.right / 2, inset.bottom / 2, size.width, size.height);
    camera.updateProjectionMatrix();
    return () => camera.clearViewOffset();
  }, [camera, size.width, size.height, inset.right, inset.bottom]);

  useFrame(({ clock }) => {
    const t = clock.elapsedTime;
    camera.position.set(CAMERA_POS[0] + Math.sin(t * 0.17) * 0.18, CAMERA_POS[1] + Math.sin(t * 0.23) * 0.05, CAMERA_POS[2]);
    camera.lookAt(CAMERA_TARGET[0], CAMERA_TARGET[1], CAMERA_TARGET[2]);
  });
  return null;
}

/**
 * What polished surfaces reflect: a dark room with the lamp overhead, the red
 * sign behind and the amber glow of the bar. Built once, in memory.
 */
function Reflections() {
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);
  useEffect(() => {
    const room = new THREE.Scene();
    room.add(new THREE.Mesh(new THREE.BoxGeometry(24, 12, 24), new THREE.MeshBasicMaterial({ color: "#1c100b", side: THREE.BackSide })));
    const glow = (color: string, power: number, at: [number, number, number], w: number, h: number) => {
      const m = new THREE.Mesh(
        new THREE.PlaneGeometry(w, h),
        new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(power), side: THREE.DoubleSide }),
      );
      m.position.set(...at);
      m.lookAt(0, 0, 0);
      room.add(m);
    };
    glow("#ffd9a8", 9, [0, 5.4, 0], 2.6, 2.6);
    glow("#ff5a3c", 3, [0, 2, -11], 7, 1.6);
    glow("#ffab5c", 2.2, [-8, 1.2, -8], 5, 2.2);
    glow("#ffab5c", 2.2, [8, 1.2, -8], 5, 2.2);
    glow("#ffcf9a", 1.0, [0, 1.5, 11], 9, 3);
    const pmrem = new THREE.PMREMGenerator(gl);
    const env = pmrem.fromScene(room, 0.03).texture;
    scene.environment = env;
    scene.environmentIntensity = 0.5;
    return () => {
      scene.environment = null;
      env.dispose();
      pmrem.dispose();
    };
  }, [gl, scene]);
  return null;
}

/** A private copy of a shared texture with its own tiling. */
function tiled(source: THREE.Texture, x: number, y: number): THREE.Texture {
  const t = source.clone();
  t.repeat.set(x, y);
  t.needsUpdate = true;
  return t;
}

const STUDS = Array.from({ length: 120 }, (_, i) => (i / 120) * Math.PI * 2);

function Table() {
  const felt = useMemo(() => feltTexture(BET_SPOTS), []);
  const walnut = useMemo(() => tiled(walnutTexture(), 2, 2), []);
  const apron = useMemo(() => tiled(walnutTexture(), 6, 0.25), []);
  const grain = useMemo(() => tiled(leatherBump(), 70, 6), []);
  const stitch = useMemo(() => tiled(stitchTexture(), 300, 1), []);
  const brass = useMemo(() => new THREE.MeshStandardMaterial({ color: "#c79a45", metalness: 1, roughness: 0.25 }), []);
  const flat: [number, number, number] = [Math.PI / 2, 0, 0];
  return (
    <group>
      {/* The cloth, with a velvet sheen at glancing angles. */}
      <mesh position={[0, TABLE_Y, 0]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
        <circleGeometry args={[FELT_RADIUS, 96]} />
        <meshPhysicalMaterial map={felt} roughness={0.95} sheen={1} sheenRoughness={0.5} sheenColor="#4fae8c" />
      </mesh>
      {/* Lacquered walnut ring between the cloth and the rail. */}
      <mesh position={[0, TABLE_Y + 0.012, 0]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
        <ringGeometry args={[FELT_RADIUS - 0.004, TABLE_RADIUS - 0.14, 128, 1]} />
        <meshPhysicalMaterial map={walnut} roughness={0.36} clearcoat={1} clearcoatRoughness={0.1} />
      </mesh>
      <mesh position={[0, TABLE_Y + 0.008, 0]} rotation={flat} material={brass}>
        <torusGeometry args={[FELT_RADIUS, 0.013, 10, 128]} />
      </mesh>
      <mesh position={[0, TABLE_Y + 0.013, 0]} rotation={flat} material={brass}>
        <torusGeometry args={[FELT_RADIUS + 0.13, 0.005, 8, 128]} />
      </mesh>
      {/* Padded leather rail with a line of stitching. */}
      <mesh position={[0, TABLE_Y + 0.035, 0]} rotation={flat} scale={[1, 1, 0.8]} castShadow receiveShadow>
        <torusGeometry args={[TABLE_RADIUS - 0.08, 0.125, 28, 160]} />
        <meshPhysicalMaterial color="#42150f" roughness={0.48} bumpMap={grain} bumpScale={1.6} clearcoat={0.4} clearcoatRoughness={0.45} />
      </mesh>
      <mesh position={[0, TABLE_Y + 0.112, 0]} rotation={flat}>
        <torusGeometry args={[TABLE_RADIUS - 0.15, 0.0045, 6, 200]} />
        <meshBasicMaterial map={stitch} transparent alphaTest={0.5} color="#b9a57c" />
      </mesh>
      {/* Brass nailheads under the rail. */}
      {STUDS.map((a) => (
        <mesh key={a} position={[Math.sin(a) * (TABLE_RADIUS - 0.052), TABLE_Y - 0.05, Math.cos(a) * (TABLE_RADIUS - 0.052)]} material={brass}>
          <sphereGeometry args={[0.017, 10, 8]} />
        </mesh>
      ))}
      {/* Apron, base band and pedestal. */}
      <mesh position={[0, TABLE_Y - 0.14, 0]} castShadow>
        <cylinderGeometry args={[TABLE_RADIUS - 0.05, TABLE_RADIUS - 0.2, 0.26, 96, 1, true]} />
        <meshPhysicalMaterial map={apron} color="#9a7a66" roughness={0.4} clearcoat={0.8} clearcoatRoughness={0.2} />
      </mesh>
      <mesh position={[0, TABLE_Y - 0.27, 0]} rotation={flat} material={brass}>
        <torusGeometry args={[TABLE_RADIUS - 0.2, 0.018, 10, 128]} />
      </mesh>
      <mesh position={[0, TABLE_Y - 0.275, 0]} rotation={[Math.PI / 2, 0, 0]}>
        <circleGeometry args={[TABLE_RADIUS - 0.2, 64]} />
        <meshStandardMaterial color="#0d0705" roughness={0.9} />
      </mesh>
      <mesh position={[0, (TABLE_Y - 0.27) / 2, 0]} castShadow>
        <cylinderGeometry args={[0.55, 1.0, TABLE_Y - 0.27, 40]} />
        <meshPhysicalMaterial map={apron} color="#6d5446" roughness={0.45} clearcoat={0.6} clearcoatRoughness={0.3} />
      </mesh>
    </group>
  );
}

/** The dealing shoe, to the dealer's right. */
function Shoe() {
  return (
    <group position={[SHOE.x + 0.1, TABLE_Y, SHOE.z + 0.04]} rotation={[0, -0.5, 0]}>
      <mesh position={[0, 0.1, 0]} castShadow receiveShadow>
        <boxGeometry args={[0.36, 0.2, 0.5]} />
        <meshPhysicalMaterial color="#0f0c0d" roughness={0.25} clearcoat={1} clearcoatRoughness={0.08} />
      </mesh>
      <mesh position={[0, 0.204, 0]}>
        <boxGeometry args={[0.31, 0.008, 0.45]} />
        <meshStandardMaterial color="#c79a45" metalness={1} roughness={0.25} />
      </mesh>
    </group>
  );
}

/** Soft-edged shaft of light: bright where you look through the middle, fading to nothing at the rim. */
const shaftMaterial = new THREE.ShaderMaterial({
  transparent: true,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
  side: THREE.DoubleSide,
  uniforms: { tint: { value: new THREE.Color("#ffd2a0") }, strength: { value: 0.04 } },
  vertexShader: /* glsl */ `
    varying vec3 vN;
    varying vec3 vV;
    varying float vH;
    void main() {
      vec4 mv = modelViewMatrix * vec4(position, 1.0);
      vN = normalize(normalMatrix * normal);
      vV = normalize(-mv.xyz);
      vH = uv.y;
      gl_Position = projectionMatrix * mv;
    }`,
  fragmentShader: /* glsl */ `
    uniform vec3 tint;
    uniform float strength;
    varying vec3 vN;
    varying vec3 vV;
    varying float vH;
    void main() {
      float facing = pow(abs(dot(normalize(vN), normalize(vV))), 2.4);
      float fall = smoothstep(0.0, 0.4, vH) * (0.2 + 0.8 * vH);
      gl_FragColor = vec4(tint * strength * facing * fall, 1.0);
    }`,
});

function Lamp() {
  const target = useMemo(() => {
    const o = new THREE.Object3D();
    o.position.set(0, TABLE_Y, -0.2);
    return o;
  }, []);
  return (
    <group>
      <primitive object={target} />
      <spotLight
        position={[0, 4.4, 0.1]}
        target={target}
        color="#ffd2a0"
        intensity={42}
        angle={0.8}
        penumbra={0.9}
        decay={2}
        castShadow
        shadow-mapSize={[2048, 2048]}
        shadow-bias={-0.0003}
        shadow-radius={6}
      />
      {/* Shade, cord and bulb. */}
      <mesh position={[0, 4.34, 0.1]}>
        <cylinderGeometry args={[0.16, 0.66, 0.4, 40, 1, true]} />
        <meshStandardMaterial color="#1d2b22" roughness={0.45} metalness={0.5} side={THREE.DoubleSide} emissive="#ffb968" emissiveIntensity={0.3} />
      </mesh>
      <mesh position={[0, 5.5, 0.1]}>
        <cylinderGeometry args={[0.012, 0.012, 2, 6]} />
        <meshBasicMaterial color="#050505" />
      </mesh>
      <mesh position={[0, 4.2, 0.1]}>
        <sphereGeometry args={[0.1, 16, 12]} />
        <meshBasicMaterial color={[9, 7, 4.4]} toneMapped={false} />
      </mesh>
      <mesh position={[0, 2.65, 0.05]} material={shaftMaterial}>
        <cylinderGeometry args={[0.5, 2.85, 3.3, 64, 1, true]} />
      </mesh>
      <Sparkles count={80} scale={[5.2, 2.4, 5]} position={[0, 2.4, 0]} size={2.2} speed={0.2} opacity={0.3} color="#ffdcae" />
    </group>
  );
}

/**
 * Two soft keys on the players. The lamp's cone ends at the edge of the cloth,
 * so without these the characters would sit in the dark behind it.
 */
function PlayerKeys() {
  const targets = useMemo(
    () =>
      [-1, 1].map((s) => {
        const o = new THREE.Object3D();
        o.position.set(s * 1.7, 2.05, -2.25);
        return o;
      }),
    [],
  );
  return (
    <>
      {targets.map((target, i) => (
        <group key={i}>
          <primitive object={target} />
          <spotLight position={[(i ? 1 : -1) * 1.1, 4.7, 2.7]} target={target} color="#ffe3c2" intensity={95} angle={0.5} penumbra={0.95} decay={2} />
        </group>
      ))}
      {/* A cool rim from the bar side separates heads and shoulders from the background. */}
      <pointLight position={[0, 3.4, -4.3]} color="#ffb070" intensity={9} distance={7} decay={2} />
    </>
  );
}

const CROWN_POINTS = Array.from({ length: 8 }, (_, i) => ({ a: (i / 8) * Math.PI * 2, h: i % 2 === 0 ? 0.17 : 0.1 }));
const JEWELS = ["#d8263a", "#2f78d0", "#2fa765", "#d8263a"];

/** A gold crown that descends over whoever takes the table. */
function WinnerCrown({ seat }: { seat: number | null }) {
  const ref = useRef<THREE.Group>(null!);
  const shown = useRef(0);
  const gold = useMemo(
    () => new THREE.MeshStandardMaterial({ color: "#f2c14e", metalness: 1, roughness: 0.2, emissive: "#a8741c", emissiveIntensity: 0.7, side: THREE.DoubleSide }),
    [],
  );
  useFrame(({ clock }, dt) => {
    const g = ref.current;
    shown.current = THREE.MathUtils.damp(shown.current, seat !== null ? 1 : 0, 4.5, Math.min(dt, 0.05));
    const k = shown.current;
    g.visible = k > 0.01;
    const top = seat !== null ? headTop(seat) : undefined;
    // Rides on the winner's head, wherever the wave takes it.
    if (top) g.position.set(top.x, top.y + 0.12 + (1 - k) * 1.1 + Math.sin(clock.elapsedTime * 2.2) * 0.02, top.z);
    g.rotation.y = clock.elapsedTime * 0.8;
    g.rotation.z = Math.sin(clock.elapsedTime * 1.3) * 0.05;
    g.scale.setScalar(Math.max(k, 0.001) * 1.15);
  });
  return (
    <group ref={ref} visible={false}>
      <mesh material={gold}>
        <cylinderGeometry args={[0.2, 0.185, 0.1, 48, 1, true]} />
      </mesh>
      <mesh position={[0, -0.05, 0]} rotation={[Math.PI / 2, 0, 0]} material={gold}>
        <torusGeometry args={[0.187, 0.015, 10, 48]} />
      </mesh>
      <mesh position={[0, 0.05, 0]} rotation={[Math.PI / 2, 0, 0]} material={gold}>
        <torusGeometry args={[0.2, 0.012, 10, 48]} />
      </mesh>
      {CROWN_POINTS.map((p, i) => (
        <group key={i} position={[Math.cos(p.a) * 0.2, 0.05, Math.sin(p.a) * 0.2]} rotation={[0, -p.a, 0]}>
          <mesh position={[0, p.h / 2, 0]} scale={[0.55, 1, 1]} material={gold}>
            <coneGeometry args={[0.07, p.h, 4]} />
          </mesh>
          <mesh position={[0, p.h + 0.02, 0]} material={gold}>
            <sphereGeometry args={[0.024, 14, 10]} />
          </mesh>
        </group>
      ))}
      {JEWELS.map((color, i) => {
        const a = (i / JEWELS.length) * Math.PI * 2 + Math.PI / 8;
        return (
          <mesh key={i} position={[Math.cos(a) * 0.196, 0, Math.sin(a) * 0.196]}>
            <sphereGeometry args={[0.024, 14, 10]} />
            <meshStandardMaterial color={color} emissive={color} emissiveIntensity={1.6} roughness={0.15} />
          </mesh>
        );
      })}
      <Sparkles count={26} scale={[1.1, 0.9, 1.1]} size={3.2} speed={0.5} opacity={0.9} color="#ffe08a" />
      <pointLight color="#ffd772" intensity={2.2} distance={2.4} decay={2} />
    </group>
  );
}

/** Glowing ring on the betting circle of the agent the viewer has picked. */
function SelectionRing({ x, z, color }: { x: number; z: number; color: string }) {
  const ref = useRef<THREE.Mesh>(null!);
  const tint = useMemo(() => new THREE.Color(color).multiplyScalar(2.4), [color]);
  useFrame(({ clock }) => {
    const k = 1 + Math.sin(clock.elapsedTime * 3) * 0.04;
    ref.current.scale.set(k, k, 1);
  });
  return (
    <mesh ref={ref} position={[x, TABLE_Y + 0.004, z]} rotation={[-Math.PI / 2, 0, 0]}>
      <ringGeometry args={[0.188, 0.214, 64]} />
      <meshBasicMaterial color={tint} toneMapped={false} transparent opacity={0.9} />
    </mesh>
  );
}

/** A warm spot that comes up on whoever takes the table. */
function WinnerLight({ seat }: { seat: number | null }) {
  const ref = useRef<THREE.PointLight>(null!);
  useFrame((_, dt) => {
    const light = ref.current;
    if (seat !== null) {
      const p = onArc(SEAT_ANGLES[seat], AGENT_RADIUS - 1.0);
      light.position.set(p.x, 3.1, p.z);
    }
    light.intensity = THREE.MathUtils.damp(light.intensity, seat !== null ? 11 : 0, 4, Math.min(dt, 0.05));
  });
  return <pointLight ref={ref} color="#ffe2b0" intensity={0} distance={5} decay={2} />;
}

interface SceneProps {
  state: ArenaState;
  selected: number;
  onSelect: (seat: number) => void;
  inset: Inset;
}

export function Scene({ state, selected, onSelect, inset }: SceneProps) {
  const { seats, dealer, winner, phase } = state;
  return (
    <Canvas
      shadows
      dpr={[1, 1.75]}
      gl={{ antialias: false, powerPreference: "high-performance" }}
      camera={{ position: CAMERA_POS, fov: 46, near: 0.1, far: 60 }}
      onPointerMissed={() => (document.body.style.cursor = "")}
    >
      <color attach="background" args={[HAZE]} />
      <fog attach="fog" args={[HAZE, 9, 24]} />
      <Rig inset={inset} />
      <Reflections />

      <hemisphereLight args={["#ffb680", "#1a0b07", 0.1]} />
      {/* Low fill from the viewer's side so faces never go fully black. */}
      <pointLight position={[0, 2.6, 4.4]} color="#ffc890" intensity={3.6} distance={12} decay={2} />
      <PlayerKeys />
      <WinnerLight seat={phase === "final" ? winner : null} />
      <WinnerCrown seat={phase === "final" ? winner : null} />

      <Bar />
      <Lamp />
      <Table />
      <Shoe />

      {seats.map((s) => (
        <Mascot key={s.seat} seat={s} champion={phase === "final" && winner === s.seat} onSelect={onSelect} />
      ))}

      {seats.map((s) => (
        <group key={s.seat}>
          <CardRack x={RACKS[s.seat].x} z={RACKS[s.seat].z} cards={s.cards} dealDelay={s.seat * 0.07} anchor={`total-${s.seat}`} />
          {s.bet > 0 && phase !== "final" ? (
            <ChipStack
              count={Math.max(1, Math.min(10, Math.round(s.bet / 20)))}
              color="#1d1a1c"
              position={[BET_SPOTS[s.seat].x, TABLE_Y, BET_SPOTS[s.seat].z]}
            />
          ) : null}
        </group>
      ))}
      <SelectionRing x={BET_SPOTS[selected].x} z={BET_SPOTS[selected].z} color={seats[selected].color} />

      <CardRack x={DEALER_RACK.x} z={DEALER_RACK.z} cards={dealer.cards} hidden={dealer.holeHidden ? 1 : undefined} dealDelay={0.2} />
      <Anchor id="dealer" position={[DEALER_RACK.x - 0.8, TABLE_Y + 0.16, DEALER_RACK.z + 0.05]} />

      <EffectComposer multisampling={4}>
        {/* Table and agents stay sharp; the bar behind them falls slightly out of focus. */}
        <DepthOfField target={[0, 1.2, -1.4]} worldFocusRange={6} bokehScale={2.4} resolutionScale={0.6} />
        <Bloom mipmapBlur intensity={0.85} luminanceThreshold={1.15} luminanceSmoothing={0.4} radius={0.78} />
        <ToneMapping mode={ToneMappingMode.ACES_FILMIC} />
      </EffectComposer>
    </Canvas>
  );
}
