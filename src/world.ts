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

export interface StreetLampVisuals {
  headMaterial: THREE.MeshStandardMaterial;
  baseEmissive: number;
  litEmissive: number;
  poolMesh: THREE.InstancedMesh;
  poolMaterial: THREE.MeshBasicMaterial;
  maxPoolOpacity: number;
  coneMesh: THREE.InstancedMesh;
  coneMaterial: THREE.MeshBasicMaterial;
  maxConeOpacity: number;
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
  /** Packed [x, headY, z, ...] bulb positions for dynamic real-time streetlamp PointLights. */
  streetLights?: Float32Array;
  /** Instanced ground light pools, downward cones, and lamp head emissive material driven by darkness. */
  streetLampVisuals?: StreetLampVisuals;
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

let cachedLampPoolTexture: THREE.CanvasTexture | null = null;
let cachedLampConeTexture: THREE.CanvasTexture | null = null;

/** Soft radial warm streetlight pool projected onto asphalt & sidewalks under every lamp. */
export function getStreetLampPoolTexture(): THREE.CanvasTexture {
  if (cachedLampPoolTexture) return cachedLampPoolTexture;
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const half = size * 0.5;
  const grad = ctx.createRadialGradient(half, half, 0, half, half, half);
  grad.addColorStop(0.0, 'rgba(255, 224, 162, 0.95)');
  grad.addColorStop(0.28, 'rgba(255, 208, 136, 0.56)');
  grad.addColorStop(0.62, 'rgba(245, 186, 108, 0.18)');
  grad.addColorStop(1.0, 'rgba(235, 170, 92, 0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  cachedLampPoolTexture = tex;
  return tex;
}

/** Soft vertical-fade volumetric beam cone hanging beneath each streetlamp head. */
export function getStreetLampConeTexture(): THREE.CanvasTexture {
  if (cachedLampConeTexture) return cachedLampConeTexture;
  const w = 32;
  const h = 128;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0.0, 'rgba(255, 234, 184, 0.92)');
  grad.addColorStop(0.35, 'rgba(255, 214, 148, 0.36)');
  grad.addColorStop(0.78, 'rgba(255, 198, 122, 0.07)');
  grad.addColorStop(1.0, 'rgba(255, 190, 110, 0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  cachedLampConeTexture = tex;
  return tex;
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
