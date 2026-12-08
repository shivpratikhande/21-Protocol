import { useFrame } from "@react-three/fiber";
import { useLayoutEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import type { Card } from "../game/blackjack";
import { CAMERA_POS, SHOE, TABLE_Y } from "./layout";
import { Anchor } from "./pins";
import { cardBack, cardFace, walnutTexture } from "./textures";

const CARD_W = 0.3;
const CARD_H = 0.42;
const RACK_W = 0.84;
/** Racks lean toward the viewer so the cards read from the spectator's seat. */
const TILT = 0.66;

/** A flat card with properly rounded corners, lying face up on the XZ plane. */
function cardGeometry(): THREE.BufferGeometry {
  const w = CARD_W;
  const h = CARD_H;
  const r = 0.022;
  const s = new THREE.Shape();
  s.moveTo(-w / 2 + r, -h / 2);
  s.lineTo(w / 2 - r, -h / 2);
  s.quadraticCurveTo(w / 2, -h / 2, w / 2, -h / 2 + r);
  s.lineTo(w / 2, h / 2 - r);
  s.quadraticCurveTo(w / 2, h / 2, w / 2 - r, h / 2);
  s.lineTo(-w / 2 + r, h / 2);
  s.quadraticCurveTo(-w / 2, h / 2, -w / 2, h / 2 - r);
  s.lineTo(-w / 2, -h / 2 + r);
  s.quadraticCurveTo(-w / 2, -h / 2, -w / 2 + r, -h / 2);
  const g = new THREE.ShapeGeometry(s, 8);
  const pos = g.attributes.position;
  const uv = g.attributes.uv;
  for (let i = 0; i < pos.count; i++) uv.setXY(i, pos.getX(i) / w + 0.5, pos.getY(i) / h + 0.5);
  g.rotateX(-Math.PI / 2);
  return g;
}

const geometry = cardGeometry();
const faces = new Map<string, THREE.Material>();
let back: THREE.Material | null = null;
let rackWood: THREE.Material | null = null;
const BRASS = new THREE.MeshStandardMaterial({ color: "#c79a45", roughness: 0.28, metalness: 1 });
/** Oxblood baize the cards rest on. */
const BAIZE = new THREE.MeshStandardMaterial({ color: "#4a0f17", roughness: 0.96 });

/** Coated card stock; a touch of self-light keeps the index legible in a dim room. */
function stock(map: THREE.Texture, glow: number): THREE.Material {
  return new THREE.MeshPhysicalMaterial({
    map,
    roughness: 0.5,
    clearcoat: 0.45,
    clearcoatRoughness: 0.35,
    emissive: "#ffffff",
    emissiveMap: map,
    emissiveIntensity: glow,
  });
}

function faceMaterial(card: Card): THREE.Material {
  const key = card.rank + card.suit;
  let m = faces.get(key);
  if (!m) {
    m = stock(cardFace(card), 0.1);
    faces.set(key, m);
  }
  return m;
}

function backMaterial(): THREE.Material {
  if (!back) back = stock(cardBack(), 0.06);
  return back;
}

function rackMaterial(): THREE.Material {
  if (!rackWood) {
    rackWood = new THREE.MeshPhysicalMaterial({ map: walnutTexture(), color: "#5a4234", roughness: 0.4, clearcoat: 0.8, clearcoatRoughness: 0.2 });
  }
  return rackWood;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const FLIGHT_S = 0.5;

interface CardProps {
  card: Card;
  tx: number;
  ty: number;
  faceDown: boolean;
  delay: number;
}

/** One card: flies in from the shoe face down, turns over as it lands, and can be flipped later. */
function CardMesh({ card, tx, ty, faceDown, delay }: CardProps) {
  const ref = useRef<THREE.Group>(null!);
  const anim = useRef({ age: 0, flip: Math.PI, y: ty, start: new THREE.Vector3() });
  const face = useMemo(() => faceMaterial(card), [card.rank, card.suit]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    const node = ref.current;
    const parent = node.parent!;
    parent.updateWorldMatrix(true, false);
    anim.current.start.copy(parent.worldToLocal(SHOE.clone()));
    node.position.copy(anim.current.start);
    node.visible = false;
  }, []);

  useFrame((_, dt) => {
    const a = anim.current;
    const node = ref.current;
    const step = Math.min(dt, 0.05);
    a.age += step;
    const p = clamp01((a.age - delay) / FLIGHT_S);
    if (p <= 0) return;
    node.visible = true;
    if (p < 1) {
      const e = 1 - Math.pow(1 - p, 3);
      node.position.set(
        THREE.MathUtils.lerp(a.start.x, tx, e),
        THREE.MathUtils.lerp(a.start.y, ty, e) + Math.sin(p * Math.PI) * 0.28,
        THREE.MathUtils.lerp(a.start.z, 0, e),
      );
      a.flip = faceDown ? Math.PI : Math.PI * (1 - e * e);
      a.y = ty;
      node.rotation.set(a.flip, (1 - e) * 1.4, 0);
      return;
    }
    a.flip = THREE.MathUtils.damp(a.flip, faceDown ? Math.PI : 0, 9, step);
    a.y = THREE.MathUtils.damp(a.y, ty, 12, step);
    node.position.set(
      THREE.MathUtils.damp(node.position.x, tx, 12, step),
      // Lift while turning over so the card does not cut through the rack.
      a.y + Math.sin(a.flip) * 0.16,
      THREE.MathUtils.damp(node.position.z, 0, 12, step),
    );
    node.rotation.set(a.flip, 0, 0);
  });

  return (
    <group ref={ref}>
      <mesh geometry={geometry} material={face} castShadow receiveShadow />
      {/* The back is the same shape turned over, a hair below the face. */}
      <mesh geometry={geometry} material={backMaterial()} rotation={[Math.PI, 0, 0]} position={[0, -0.0025, 0]} castShadow />
    </group>
  );
}

interface RackProps {
  x: number;
  z: number;
  cards: Card[];
  /** Index of a card kept face down (the dealer's hole card), if any. */
  hidden?: number;
  /** Seconds before this rack's first card leaves the shoe. */
  dealDelay: number;
  /** Id of the DOM label (the hand total) that floats above this rack. */
  anchor?: string;
}

/** A leaning walnut rack holding one hand. */
export function CardRack({ x, z, cards, hidden, dealDelay, anchor }: RackProps) {
  const yaw = Math.atan2(CAMERA_POS[0] - x, CAMERA_POS[2] - z);
  const n = cards.length;
  const spacing = n > 1 ? Math.min(0.21, (RACK_W - CARD_W - 0.04) / (n - 1)) : 0;
  const rise = (CARD_H / 2) * Math.sin(TILT);
  const wood = rackMaterial();
  return (
    <group position={[x, TABLE_Y, z]} rotation={[0, yaw, 0]}>
      {/* Back leg of the rack. */}
      <mesh position={[0, rise, -(CARD_H / 2) * Math.cos(TILT) - 0.03]} material={wood} castShadow>
        <boxGeometry args={[RACK_W, rise * 2 + 0.02, 0.03]} />
      </mesh>
      <group position={[0, rise + 0.03, 0]} rotation={[TILT, 0, 0]}>
        <mesh position={[0, -0.016, 0]} material={wood} castShadow receiveShadow>
          <boxGeometry args={[RACK_W, 0.022, CARD_H + 0.07]} />
        </mesh>
        <mesh position={[0, -0.0035, 0]} material={BAIZE} receiveShadow>
          <boxGeometry args={[RACK_W - 0.05, 0.004, CARD_H + 0.02]} />
        </mesh>
        <mesh position={[0, 0.004, CARD_H / 2 + 0.03]} material={BRASS} castShadow>
          <boxGeometry args={[RACK_W, 0.032, 0.018]} />
        </mesh>
        {cards.map((card, i) => (
          <CardMesh
            key={card.id}
            card={card}
            tx={(i - (n - 1) / 2) * spacing}
            ty={0.004 + i * 0.007}
            faceDown={hidden === i}
            delay={i < 2 ? dealDelay + i * 0.42 : 0}
          />
        ))}
      </group>
      {/* The total sits at the rack's front-left foot, clear of the name plate and badge above. */}
      {anchor ? <Anchor id={anchor} position={[-RACK_W / 2 + 0.03, 0.07, 0.25]} /> : null}
    </group>
  );
}
