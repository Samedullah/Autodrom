import * as THREE from 'three';
import type { MapId } from './data';
import type { GameSettings } from './save';
import { createAutodromWorld } from './autodromTrack';
import { createOpenWorld } from './openWorld';
import { createBushidoPeakWorld, createNurburgringWorld, createSpaWorld } from './spa';
import type { HeightGrid, WallGrid } from './terrain';

export interface WorldCollider {
  x: number;
  z: number;
  halfX: number;
  halfZ: number;
}

export interface WorldData {
  root: THREE.Group;
  colliders: WorldCollider[];
  spawn: THREE.Vector3;
  spawnYaw: number;
  speedGates: SpeedGate[];
  ramps: Ramp[];
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
  /** Pre-baked 2D top-down road/track canvas for the HUD minimap. */
  minimapCanvas?: HTMLCanvasElement | null;
  /** Bounds used when baking `minimapCanvas` (defaults to `bounds`). */
  minimapBounds?: { minX: number; maxX: number; minZ: number; maxZ: number };
  /** Ground height field of maps with real elevation; null means flat ground at 0. */
  terrain: HeightGrid | null;
  /** Barriers and walls of maps built from a model; null when there are none. */
  walls: WallGrid | null;
  /** Resolves once content loaded in the background (a map model) is in place. */
  ready: Promise<void>;
  /** 0..1 share of that background loading done. */
  loadProgress: () => number;
}

export interface SpeedGate {
  id: string;
  center: THREE.Vector3;
  direction: THREE.Vector3;
  halfWidth: number;
}

/** A wedge driven up along `direction`; it drops off vertically at the high end. */
export interface Ramp {
  center: THREE.Vector3;
  direction: THREE.Vector3;
  length: number;
  halfWidth: number;
  height: number;
}

/**
 * Height of the drivable surface at (x, z): the map's terrain (flat 0 without
 * one), or a ramp standing higher. When `slope` is given it receives that
 * surface's rise per metre along world X and Z.
 */
export function groundHeightAt(world: Pick<WorldData, 'ramps' | 'terrain'>, x: number, z: number, slope?: THREE.Vector2): number {
  const terrain = world.terrain?.sample(x, z, slope);
  let height = terrain ?? 0;
  if (terrain === undefined || terrain === null) slope?.set(0, 0);
  for (const ramp of world.ramps) {
    const dx = x - ramp.center.x;
    const dz = z - ramp.center.z;
    const along = dx * ramp.direction.x + dz * ramp.direction.z + ramp.length / 2;
    const across = dx * ramp.direction.z - dz * ramp.direction.x;
    if (along < 0 || along > ramp.length || Math.abs(across) > ramp.halfWidth) continue;
    const rampHeight = ramp.center.y + ramp.height * along / ramp.length;
    if (rampHeight <= height) continue;
    height = rampHeight;
    slope?.set(ramp.direction.x, ramp.direction.z).multiplyScalar(ramp.height / ramp.length);
  }
  return height;
}

// The map never moves: compute its matrices once and let the renderer skip
// the whole subtree in its per-frame matrix update.
export function freezeStatic(root: THREE.Object3D): void {
  root.updateMatrixWorld(true);
  root.traverse((object) => { object.matrixAutoUpdate = false; });
  root.matrixWorldAutoUpdate = false;
}

export function buildWorld(mapId: MapId, settings: GameSettings): WorldData {
  const world = mapId === 'autodrom-gp'
    ? createAutodromWorld(settings)
    : mapId === 'spa'
      ? createSpaWorld(settings)
      : mapId === 'nurburgring'
        ? createNurburgringWorld(settings)
        : mapId === 'bushido-peak'
          ? createBushidoPeakWorld(settings)
          : createOpenWorld(settings);
  freezeStatic(world.root);
  return world;
}
