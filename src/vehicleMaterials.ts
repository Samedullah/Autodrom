import * as THREE from 'three';
import type { GameSettings } from './save';

// Tunes the materials of an imported car once, when its model loads, so the
// car reads like a car under the sky environment: lacquered paint with a
// clear coat, mirror-like chrome, smooth reflective glass, matte rubber,
// metallic rims, lacquered carbon — plus distinct, car-locked snow patches &
// windblown frost streaks on upward-facing exterior bodywork in snowy weather.

type Kind = 'glass' | 'rubber' | 'rim' | 'chrome' | 'carbon' | 'paint';

const GLASS = /glass|window|windscreen|windshield|(^|[^a-z])lens/i;
const RUBBER = /tire|tyre|rubber/i;
const RIM = /(^|[^a-z])rims?([^a-z]|$)|wheel|alloy/i;
const CHROME = /chrome|chrm/i;
const CARBON = /carbon/i;
const PAINT = /car_?paint|coloured|colou?r|paint|(^|[^a-z])body/i;
const NOT_PAINT = /plast|interior|trim|black|glass|light|lamp|chrome|carbon|tire|tyre|(^|[^a-z])rims?([^a-z]|$)|wheel|brake|calip|callip|detail|disc|rotor|seat|engine|grill|grille|badge|logo|plate/i;
const SKIP_SNOW_MESH = /wheel|rim|tire|tyre|calip|callip|disc|rotor|brake|light|lamp|headlight|taillight|glass|window|windscreen|windshield|lens|interior|seat|steer|cockpit|dash|exhaust|muffler|plate|badge|logo|grill/i;

const PAINT_CLEARCOAT_ROUGHNESS = 0.03;
const CARBON_CLEARCOAT_ROUGHNESS = 0.06;

/** Shared uniform updated from Environment's snow & snowAccumulation (0..1). */
const GLOBAL_CAR_SNOW_UNIFORM = { value: 0 };

const CAR_SNOW_PARS_VERT = /* glsl */ `
#include <common>
varying vec2 vCarSnowXZ;
varying float vCarSnowUp;
`;

const CAR_SNOW_BODY_VERT = /* glsl */ `
#include <project_vertex>
{
  float carScaleX = length( modelMatrix[ 0 ].xyz );
  float carScaleZ = length( modelMatrix[ 2 ].xyz );
  vCarSnowXZ = vec2( transformed.x * carScaleX, transformed.z * carScaleZ );
  vCarSnowUp = inverseTransformDirection( transformedNormal, viewMatrix ).y;
}
`;

const CAR_SNOW_PARS_FRAG = /* glsl */ `
#include <common>
uniform float uCarSnow;
varying vec2 vCarSnowXZ;
varying float vCarSnowUp;

float carSnowHash(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

float carSnowNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = carSnowHash(i);
  float b = carSnowHash(i + vec2(1.0, 0.0));
  float c = carSnowHash(i + vec2(0.0, 1.0));
  float d = carSnowHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
`;

const CAR_SNOW_APPLY_FRAG = /* glsl */ `
#include <metalnessmap_fragment>
float csAppliedBlend = 0.0;
if (uCarSnow > 0.003) {
  float carUpY = gl_FrontFacing ? vCarSnowUp : -vCarSnowUp;
  // Covers roof, hood, trunk, upper fenders, and spoiler while keeping vertical doors clean.
  float carTopMask = smoothstep(0.24, 0.70, carUpY);
  if (carTopMask > 0.004) {
    // Combine organic snow patches + longitudinal wind-swept streaks along the car's Z axis + fine frost sparkle.
    float csCoarse = carSnowNoise(vCarSnowXZ * 1.85);
    float csStreak = carSnowNoise(vec2(vCarSnowXZ.x * 9.5, vCarSnowXZ.y * 2.2) + vec2(7.3, 14.1));
    float csFine   = carSnowNoise(vCarSnowXZ * 24.0 + vec2(3.1, 19.8));
    float csGrain  = csCoarse * 0.44 + csStreak * 0.36 + csFine * 0.20;
    float csThresh = 0.84 - uCarSnow * 0.96;
    float csCover  = carTopMask * smoothstep(csThresh - 0.16, csThresh + 0.14, csGrain);
    csAppliedBlend = csCover * min(0.90, 0.26 + uCarSnow * 0.78);
    vec3 csColor   = vec3(0.95, 0.975, 1.0) * (0.92 + 0.12 * csFine);
    diffuseColor.rgb = mix(diffuseColor.rgb, csColor, csAppliedBlend);
    // Crucial on metallic paints: snow is a matte dielectric (metalness -> 0, high roughness),
    // otherwise metallic=0.8 paint multiplies diffuseColor by 0.2 and hides the white snow!
    metalnessFactor *= (1.0 - csAppliedBlend * 0.96);
    roughnessFactor = mix(roughnessFactor, 0.84 - 0.08 * csFine, csAppliedBlend);
  }
}
`;

const CAR_SNOW_CLEARCOAT_FRAG = /* glsl */ `
#include <lights_physical_fragment>
#ifdef USE_CLEARCOAT
  material.clearcoat *= (1.0 - csAppliedBlend * 0.92);
#endif
`;

/** Attaches the car-locked rooftop/hood snow shader hook once before shader compilation. */
export function installCarSnowShader(material: THREE.MeshStandardMaterial): void {
  if (material.transparent || material.userData.carSnowInstalled) return;
  material.userData.carSnowInstalled = true;
  material.customProgramCacheKey = () => 'autodrom-car-snow-v2';
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uCarSnow = GLOBAL_CAR_SNOW_UNIFORM;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', CAR_SNOW_PARS_VERT)
      .replace('#include <project_vertex>', CAR_SNOW_BODY_VERT);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', CAR_SNOW_PARS_FRAG)
      .replace('#include <metalnessmap_fragment>', CAR_SNOW_APPLY_FRAG)
      .replace('#include <lights_physical_fragment>', CAR_SNOW_CLEARCOAT_FRAG);
  };
}

/** Sets global car-top snow dusting level (0..1). */
export function setCarSnowLevel(level: number): void {
  GLOBAL_CAR_SNOW_UNIFORM.value = THREE.MathUtils.clamp(level, 0, 1);
}

/** What the user's quality setting currently allows; applied to newly loaded models too. */
let currentQuality: GameSettings['quality'] = 'high';

function materialsOf(mesh: THREE.Mesh): THREE.Material[] {
  return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
}

function luminance(material: THREE.Material): number {
  const color = (material as THREE.MeshStandardMaterial).color;
  return color ? 0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b : 0;
}

function toPhysical(material: THREE.MeshStandardMaterial): THREE.MeshPhysicalMaterial {
  if ((material as THREE.MeshPhysicalMaterial).isMeshPhysicalMaterial) return material as THREE.MeshPhysicalMaterial;
  const physical = new THREE.MeshPhysicalMaterial();
  // Copy only the standard properties; the physical ones keep their defaults.
  THREE.MeshStandardMaterial.prototype.copy.call(physical, material);
  // MeshStandardMaterial.copy resets the shader defines to the standard set.
  (physical as unknown as { defines: Record<string, string> }).defines = { STANDARD: '', PHYSICAL: '' };
  return physical;
}

function classify(label: string, material: THREE.Material): Kind | null {
  if (GLASS.test(label)) return 'glass';
  if (RUBBER.test(label)) return 'rubber';
  if (CHROME.test(label)) return 'chrome';
  if (CARBON.test(label)) return 'carbon';
  // A dark "wheel" material is the tyre side of the wheel, not the rim.
  if (RIM.test(label)) return luminance(material) > 0.06 ? 'rim' : 'rubber';
  if (PAINT.test(label) && !NOT_PAINT.test(label)) return 'paint';
  return null;
}

/**
 * Refines a freshly loaded car model in place (before it is cached and
 * cloned). Returns the clear-coated materials so their varnish can follow the
 * quality setting.
 */
export function refineVehicleMaterials(model: THREE.Object3D, carLength: number): THREE.MeshPhysicalMaterial[] {
  const meshes: THREE.Mesh[] = [];
  model.traverse((object) => { if ((object as THREE.Mesh).isMesh) meshes.push(object as THREE.Mesh); });
  const kinds = new Map<THREE.Material, Kind>();
  const authoredClearcoat = new Set<THREE.Material>();
  const allStandardMaterials = new Set<THREE.MeshStandardMaterial>();
  const excludedFromSnow = new Set<THREE.Material>();

  for (const mesh of meshes) {
    let label = mesh.name;
    for (let parent = mesh.parent; parent && parent !== model; parent = parent.parent) label += ' ' + parent.name;
    for (const material of materialsOf(mesh)) {
      if (!(material as THREE.MeshStandardMaterial).isMeshStandardMaterial) continue;
      const std = material as THREE.MeshStandardMaterial;
      allStandardMaterials.add(std);
      const fullLabel = material.name + ' ' + label;
      if (SKIP_SNOW_MESH.test(fullLabel) || std.emissiveIntensity > 0.4 && (std.emissive.r + std.emissive.g + std.emissive.b) > 0.15) {
        excludedFromSnow.add(material);
      }
      if (((material as THREE.MeshPhysicalMaterial).clearcoat ?? 0) > 0) authoredClearcoat.add(material);
      if (kinds.has(material)) continue;
      const kind = classify(fullLabel, material);
      if (kind) kinds.set(material, kind);
    }
  }

  // No paint by name: the paint is the material covering the most of the
  // car's outer shell (spanning most of its length).
  const hasPaint = [...kinds.values()].includes('paint') || authoredClearcoat.size > 0;
  if (!hasPaint) {
    const area = new Map<THREE.Material, number>();
    const box = new THREE.Box3();
    const size = new THREE.Vector3();
    model.updateMatrixWorld(true);
    for (const mesh of meshes) {
      const materials = materialsOf(mesh);
      if (materials.length !== 1 || kinds.has(materials[0]) || materials[0].transparent) continue;
      box.setFromObject(mesh).getSize(size);
      if (size.z < carLength * 0.6) continue;
      area.set(materials[0], (area.get(materials[0]) ?? 0) + size.x * size.z + size.y * size.z);
    }
    const largest = [...area.entries()].sort((a, b) => b[1] - a[1])[0];
    if (largest) kinds.set(largest[0], 'paint');
  }

  const replaced = new Map<THREE.Material, THREE.Material>();
  const varnished: THREE.MeshPhysicalMaterial[] = [];
  for (const [material, kind] of kinds) {
    const standard = material as THREE.MeshStandardMaterial;
    if (kind === 'glass') {
      standard.roughness = Math.min(standard.roughness, 0.05);
      standard.metalness = 0;
      standard.envMapIntensity = 1.3;
      excludedFromSnow.add(standard);
    } else if (kind === 'rubber') {
      standard.roughness = Math.max(standard.roughness, 0.85);
      standard.metalness = 0;
      standard.envMapIntensity = 0.5;
      excludedFromSnow.add(standard);
    } else if (kind === 'rim') {
      standard.metalness = Math.max(standard.metalness, 0.75);
      standard.roughness = Math.min(standard.roughness, 0.35);
      excludedFromSnow.add(standard);
    } else if (kind === 'chrome') {
      standard.metalness = 1;
      standard.roughness = Math.min(standard.roughness, 0.1);
    } else if (!authoredClearcoat.has(material)) {
      // Paint and carbon: a clear coat over the base layer.
      const physical = toPhysical(standard);
      physical.userData.clearcoat = 1;
      physical.clearcoatRoughness = kind === 'paint' ? PAINT_CLEARCOAT_ROUGHNESS : CARBON_CLEARCOAT_ROUGHNESS;
      if (kind === 'paint') physical.roughness = THREE.MathUtils.clamp(physical.roughness, 0.2, 0.5);
      physical.clearcoat = currentQuality === 'low' ? 0 : 1;
      if (!excludedFromSnow.has(material)) installCarSnowShader(physical);
      varnished.push(physical);
      if (physical !== material) replaced.set(material, physical);
    }
  }
  for (const material of authoredClearcoat) {
    const physical = material as THREE.MeshPhysicalMaterial;
    physical.clearcoatRoughness = Math.min(physical.clearcoatRoughness, 0.08);
    physical.userData.clearcoat = physical.clearcoat;
    if (!excludedFromSnow.has(material)) installCarSnowShader(physical);
    varnished.push(physical);
  }
  // Also attach snow shader to any remaining exterior matte/trim/spoiler body materials!
  for (const std of allStandardMaterials) {
    if (replaced.has(std) || excludedFromSnow.has(std)) continue;
    installCarSnowShader(std);
  }
  if (replaced.size > 0) {
    for (const mesh of meshes) {
      mesh.material = Array.isArray(mesh.material)
        ? mesh.material.map((material) => replaced.get(material) ?? material)
        : replaced.get(mesh.material) ?? mesh.material;
    }
    for (const material of replaced.keys()) material.dispose();
  }
  applyVarnishQuality(varnished, currentQuality);
  return varnished;
}

/** Low quality drops the clear coat (one less specular layer per pixel). */
export function applyVarnishQuality(materials: THREE.MeshPhysicalMaterial[], quality: GameSettings['quality']): void {
  currentQuality = quality;
  for (const material of materials) {
    material.clearcoat = quality === 'low' ? 0 : (material.userData.clearcoat as number | undefined) ?? 1;
  }
}

export function setVarnishQualityDefault(quality: GameSettings['quality']): void {
  currentQuality = quality;
}
