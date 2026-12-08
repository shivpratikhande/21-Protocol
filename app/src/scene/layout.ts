/** Where everything sits. Units are loosely metres; the table is oversized on purpose. */
import * as THREE from "three";

export const TABLE_Y = 1.0;
export const CAMERA_POS: [number, number, number] = [0, 3.0, 5.0];
export const CAMERA_TARGET: [number, number, number] = [0, 1.25, -0.6];

const DEG = Math.PI / 180;
/** Seat angles, measured from the far side of the table. Left to right as the viewer sees them. */
export const SEAT_ANGLES = [-58, -20, 20, 58].map((d) => d * DEG);
export const AGENT_RADIUS = 2.95;
const RACK_RADIUS = 1.55;

export function onArc(angle: number, radius: number): { x: number; z: number } {
  return { x: Math.sin(angle) * radius, z: -Math.cos(angle) * radius };
}

/** Card racks, one per agent, and the betting circle in front of each. */
export const RACKS = SEAT_ANGLES.map((a) => onArc(a, RACK_RADIUS));
export const BET_SPOTS = RACKS.map((r) => ({ x: r.x, z: r.z + 0.5 }));
export const DEALER_RACK = { x: 0, z: 1.08 };
/** Cards are dealt from here. */
export const SHOE = new THREE.Vector3(1.42, TABLE_Y + 0.2, 0.92);

/** Space the HUD covers, so the camera can keep the table centred in what is left. */
export interface Inset {
  right: number;
  bottom: number;
}
