import * as THREE from "three";
import { chipEdge, chipTop } from "./textures";

const CHIP_H = 0.024;
const geometry = new THREE.CylinderGeometry(0.082, 0.082, CHIP_H, 28);
const materials = new Map<string, THREE.Material[]>();

function chipMaterials(color: string): THREE.Material[] {
  let m = materials.get(color);
  if (!m) {
    // Clay-composite look: matte body with a faint sheen.
    const face = new THREE.MeshPhysicalMaterial({ map: chipTop(color), roughness: 0.55, clearcoat: 0.25, clearcoatRoughness: 0.5 });
    m = [new THREE.MeshPhysicalMaterial({ map: chipEdge(color), roughness: 0.5, clearcoat: 0.25, clearcoatRoughness: 0.5 }), face, face];
    materials.set(color, m);
  }
  return m;
}

/** A stack of `count` chips standing on the table at `position`. */
export function ChipStack({ count, color, position }: { count: number; color: string; position: [number, number, number] }) {
  const mats = chipMaterials(color);
  return (
    <group position={position}>
      {Array.from({ length: count }, (_, i) => (
        <mesh
          key={i}
          geometry={geometry}
          material={mats}
          // A little slop so the stack looks hand-built.
          position={[Math.sin(i * 12.9) * 0.006, CHIP_H / 2 + i * (CHIP_H + 0.0008), Math.cos(i * 7.3) * 0.006]}
          rotation={[0, i * 0.7, 0]}
          castShadow
          receiveShadow
        />
      ))}
    </group>
  );
}

/** An agent's bankroll: one chip per 50, in stacks of ten. */
export function Bankroll({ chips, color, position }: { chips: number; color: string; position: [number, number, number] }) {
  const discs = Math.max(0, Math.min(60, Math.round(chips / 50)));
  const stacks: number[] = [];
  for (let left = discs; left > 0; left -= 10) stacks.push(Math.min(10, left));
  return (
    <group position={position}>
      {stacks.map((count, k) => (
        <ChipStack key={k} count={count} color={color} position={[((k % 3) - 1) * 0.185, 0, Math.floor(k / 3) * 0.185]} />
      ))}
    </group>
  );
}
