/**
 * Labels pinned to things in the 3D scene. The labels are ordinary DOM elements
 * (crisp text, real buttons) rendered outside the canvas; an <Anchor> inside the
 * scene moves the matching element to its on-screen position every frame.
 */
import { useFrame } from "@react-three/fiber";
import { useMemo, useRef } from "react";
import * as THREE from "three";

const elements = new Map<string, HTMLElement>();
const refs = new Map<string, (el: HTMLElement | null) => void>();

/** Ref callback for the DOM element that should follow the anchor called `id`. */
export function pinRef(id: string): (el: HTMLElement | null) => void {
  let ref = refs.get(id);
  if (!ref) {
    ref = (el) => {
      if (el) elements.set(id, el);
      else elements.delete(id);
    };
    refs.set(id, ref);
  }
  return ref;
}

export function Anchor({ id, position }: { id: string; position: [number, number, number] }) {
  const ref = useRef<THREE.Group>(null!);
  const v = useMemo(() => new THREE.Vector3(), []);
  useFrame(({ camera, size }) => {
    const el = elements.get(id);
    if (!el) return;
    ref.current.getWorldPosition(v).project(camera);
    const x = (v.x * 0.5 + 0.5) * size.width;
    const y = (-v.y * 0.5 + 0.5) * size.height;
    el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -50%)`;
    el.style.visibility = v.z < 1 ? "visible" : "hidden";
  });
  return <group ref={ref} position={position} />;
}
