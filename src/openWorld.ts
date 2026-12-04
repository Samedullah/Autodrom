import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { GameSettings } from './save';
import { HeightGrid, WallGrid, forEachWorldTriangle } from './terrain';
import { bakeOpenWorldMinimap } from './minimap';
import {
  getStreetLampConeTexture,
  getStreetLampPoolTexture,
  type Ramp,
  type SpeedGate,
  type StreetLampVisuals,
  type WorldCollider,
  type WorldData,
} from './world';

// Expansive ~3.3 km × 2.8 km connected Open World ("Şehir + Otoban + Dağ + Orman"):
// 1. Metropolis Downtown & Coastal Waterfront (7×5 avenue grid, skyscrapers, central plaza, harbor drift yard)
// 2. 8.6 km Divided Ring Expressway ("O-1 Çevre Otobanı") with 4 interchanges & 4 speed gates
// 3. North Mountain Touge Pass ("Kuzey Dağ Geçidi") climbing to a 96 m scenic summit overlook
// 4. East Pine Forest & Lakeside Valley Roads ("Doğu Orman Yolları") with rolling hills & bridge

const HEIGHT_CELL = 3;
const WALL_CELL = 0.6;
const BATCH_CHUNK = 460;

const BOUNDS = {
  minX: -1620,
  maxX: 1620,
  minZ: -1240,
  maxZ: 1460,
} as const;

// City street coordinates (5 N-S avenues × 5 E-W avenues = 960 m × 960 m urban core, 6x larger than before)
const CITY_X = [-840, -600, -360, -120, 120] as const;
const CITY_Z = [-720, -480, -240, 0, 240] as const;
const CENTRAL_ROUNDABOUT = { x: -360, z: -240, outerR: 36, islandR: 13 };

interface RoadSample {
  x: number;
  y: number;
  z: number;
  tx: number;
  tz: number;
  rx: number;
  rz: number;
  halfWidth: number;
  vergeWidth: number;
}

interface SplineRoute {
  id: string;
  samples: RoadSample[];
  halfWidth: number;
  vergeWidth: number;
  closed: boolean;
  divided: boolean;
  guardrailLeft: boolean;
  guardrailRight: boolean;
}

interface OpenWorldTextures {
  asphalt: THREE.CanvasTexture;
  highwayAsphalt: THREE.CanvasTexture;
  windowHighrise: THREE.CanvasTexture;
  windowMidrise: THREE.CanvasTexture;
}

let cachedTextures: OpenWorldTextures | null = null;

function getOpenWorldTextures(): OpenWorldTextures {
  if (cachedTextures) return cachedTextures;

  const makeAsphalt = (baseHex: string, grain: number): THREE.CanvasTexture => {
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = baseHex;
    ctx.fillRect(0, 0, size, size);
    const img = ctx.getImageData(0, 0, size, size);
    const d = img.data;
    let s = 48271;
    for (let i = 0; i < d.length; i += 4) {
      s = (s * 16807) % 2147483647;
      const n = ((s / 2147483647) - 0.5) * grain;
      d[i] = Math.min(255, Math.max(0, d[i] + n));
      d[i + 1] = Math.min(255, Math.max(0, d[i + 1] + n));
      d[i + 2] = Math.min(255, Math.max(0, d[i + 2] + n));
    }
    ctx.putImageData(img, 0, 0);
    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  };

  const makeFacade = (glassBg: string, litA: string, litB: string, cols: number, rows: number): THREE.CanvasTexture => {
    const w = 256;
    const h = 512;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = glassBg;
    ctx.fillRect(0, 0, w, h);

    const cw = w / cols;
    const rh = h / rows;
    let seed = 9137;
    const rand = (): number => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    for (let r = 0; r < rows; r += 1) {
      // Horizontal spandrel band between floors
      ctx.fillStyle = 'rgba(14, 19, 22, 0.72)';
      ctx.fillRect(0, r * rh, w, Math.max(2, rh * 0.24));
      for (let c = 0; c < cols; c += 1) {
        const p = rand();
        if (p < 0.28) {
          ctx.fillStyle = p < 0.16 ? litA : litB;
        } else if (p < 0.58) {
          ctx.fillStyle = 'rgba(130, 165, 180, 0.28)';
        } else {
          ctx.fillStyle = 'rgba(26, 36, 42, 0.65)';
        }
        ctx.fillRect(c * cw + cw * 0.14, r * rh + rh * 0.28, cw * 0.72, rh * 0.62);
      }
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  };

  cachedTextures = {
    asphalt: makeAsphalt('#2c3234', 18),
    highwayAsphalt: makeAsphalt('#262c2e', 20),
    windowHighrise: makeFacade('#24343b', '#cfe9f2', '#f3dfb6', 8, 24),
    windowMidrise: makeFacade('#3d433f', '#f0dec0', '#cbd9ce', 6, 14),
  };
  return cachedTextures;
}

function seededRandom(seed: number): () => number {
  let value = seed;
  return () => {
    value = (value * 16807) % 2147483647;
    return (value - 1) / 2147483646;
  };
}

function smoothstep(x: number, edge0: number, edge1: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Master natural elevation field (before road-bed carving):
 * - City & Waterfront (`x ∈ [-920, 170], z ∈ [-780, 270]`): flat 0 m basin
 * - South Sea (`z < -775`): drops gently below sea level (-4.5 m)
 * - North Mountain Massif (`z > 290`): rises up to 96 m along the pass & 155 m on surrounding peaks
 * - East Woodland Valley (`x > 180`): rolling forested hills (0..34 m) with a calm lake hollow around (500, -450)
 */
function naturalTerrainHeight(x: number, z: number): number {
  // City flat mask (1 inside city + immediate connectors, 0 outside)
  const inCityX = 1 - smoothstep(Math.max(-910 - x, x - 165), 0, 150);
  const inCityZ = 1 - smoothstep(Math.max(-760 - z, z - 265), 0, 130);
  const cityFlat = inCityX * inCityZ;

  // South coastal bay depression
  const seaDrop = -5.4 * smoothstep(-z, 755, 920) * (1 - 0.85 * smoothstep(Math.abs(z + 980), 0, 42) * smoothstep(x, -1420, -1300));

  // North Mountain Massif: spans West Canyon (-1120) across Central Summit (+65) to East Canyon (+520)
  // carrying the 5 km serpentine touge drift pass cleanly without vertical cliff walls cutting across switchbacks.
  const northMask = smoothstep(z, 270, 540) * (1 - 0.72 * smoothstep(z, 1045, 1245));
  const centralValleyShoulder = Math.exp(-(((x + 180) / 760) ** 2) - (((z - 790) / 370) ** 2));
  const westPeak = Math.exp(-(((x + 1040) / 310) ** 2) - (((z - 780) / 310) ** 2));
  const eastPeak = Math.exp(-(((x - 490) / 290) ** 2) - (((z - 820) / 280) ** 2));
  const ridgeDetail = 6.0 * Math.sin(x * 0.0068 + 0.4) * Math.cos(z * 0.0078) + 3.2 * Math.sin(x * 0.014 - z * 0.012);
  const mountainY = northMask * (88 * centralValleyShoulder + 112 * westPeak + 94 * eastPeak + Math.max(0, ridgeDetail));
  // Far northern backdrop mountains beyond the highway (z > 1300)
  const farNorthBackdrop = smoothstep(z, 1295, 1450) * (58 + 26 * Math.sin(x * 0.0055) + 14 * Math.cos(x * 0.013));

  // Northern Highway corridor shelf (~28-30 m along z ≈ 1240)
  const northHwyBand = smoothstep(z, 980, 1200) * (1 - smoothstep(z, 1290, 1420)) * smoothstep(x, -1250, -700) * (1 - smoothstep(x, 950, 1420));
  const northShelfY = 28 * northHwyBand;

  // East Woodland rolling hills
  const eastMask = smoothstep(x, 155, 380) * smoothstep(z, -920, -640);
  const rolling = 16
    + 9.5 * Math.sin(x * 0.0048 + z * 0.0036)
    + 6.5 * Math.cos(x * 0.0082 - z * 0.0064)
    + 3.2 * Math.sin(x * 0.016 + z * 0.015);
  let forestY = eastMask * Math.max(0, rolling);

  // Scenic forest lake hollow centered near (495, -455) at water level y = 2.2 m
  const lakeDist = Math.hypot((x - 495) / 145, (z + 455) / 115);
  if (lakeDist < 1.55) {
    const lakeBlend = 1 - smoothstep(lakeDist, 0.72, 1.55);
    forestY = forestY * (1 - lakeBlend) + (-1.2) * lakeBlend;
  }

  // Western rolling coastal bluffs outside the West Highway (x < -1410)
  const westBluff = smoothstep(-x, 1410, 1590) * smoothstep(z, -650, -150) * (32 + 14 * Math.sin(z * 0.007));

  const combined = Math.max(mountainY, northShelfY, forestY) + farNorthBackdrop + westBluff + seaDrop;
  return combined * (1 - cityFlat);
}

/** Builds a smooth RoadSample array from 3D control knots, pinning start/end heights & smoothing grades. */
function buildSplineRoute(
  id: string,
  knots: Array<[number, number, number]>,
  closed: boolean,
  spacingMetres: number,
  halfWidth: number,
  vergeWidth: number,
  divided: boolean,
  guardrailLeft: boolean,
  guardrailRight: boolean,
): SplineRoute {
  const pts = knots.map(([x, y, z]) => new THREE.Vector3(x, y, z));
  const curve = new THREE.CatmullRomCurve3(pts, closed, 'centripetal', 0.45);
  const totalLen = curve.getLength();
  const count = Math.max(24, Math.round(totalLen / spacingMetres));
  const raw: THREE.Vector3[] = [];
  for (let i = 0; i <= (closed ? count - 1 : count); i += 1) {
    const u = closed ? i / count : i / count;
    raw.push(curve.getPointAt(u));
  }

  // Gentle vertical smoothing pass so crests and dips feel silky at 250+ km/h while preserving exact endpoints.
  const ys = raw.map((p) => p.y);
  for (let pass = 0; pass < 3; pass += 1) {
    const copy = ys.slice();
    for (let i = 0; i < ys.length; i += 1) {
      if (!closed && (i === 0 || i === ys.length - 1)) continue;
      if (!closed && (i === 1 || i === ys.length - 2)) {
        ys[i] = 0.2 * copy[i - 1] + 0.6 * copy[i] + 0.2 * copy[i + 1];
        continue;
      }
      const prev = copy[(i - 1 + ys.length) % ys.length];
      const next = copy[(i + 1) % ys.length];
      ys[i] = 0.25 * prev + 0.5 * copy[i] + 0.25 * next;
    }
  }

  const samples: RoadSample[] = raw.map((p, i) => {
    const prev = raw[closed ? (i - 1 + raw.length) % raw.length : Math.max(0, i - 1)];
    const next = raw[closed ? (i + 1) % raw.length : Math.min(raw.length - 1, i + 1)];
    let tx = next.x - prev.x;
    let tz = next.z - prev.z;
    const len = Math.hypot(tx, tz) || 1;
    tx /= len;
    tz /= len;
    return {
      x: p.x,
      y: ys[i],
      z: p.z,
      tx,
      tz,
      rx: tz,
      rz: -tx,
      halfWidth,
      vergeWidth,
    };
  });

  return { id, samples, halfWidth, vergeWidth, closed, divided, guardrailLeft, guardrailRight };
}

export function buildAllRoutes(): {
  routes: SplineRoute[];
  ringRoute: SplineRoute;
  mountainRoute: SplineRoute;
  summitLookout: { x: number; y: number; z: number; radius: number };
} {
  // 1. 8.6 km Closed Ring Expressway ("O-1 Çevre Otobanı")
  // Exact junction anchors:
  //   West Interchange:  (-1360,  0,    0)
  //   North Mountain:    (    0, 30, 1240)
  //   North Forest:      (  680, 28, 1240)
  //   East Forest:       ( 1380, 12,    0)
  //   South Forest:      (  620,  0, -980)
  //   South Causeway:    ( -360,  0, -980)
  const ringRoute = buildSplineRoute(
    'ring-highway',
    [
      [-1360, 0, -680],
      [-1360, 0, -340],
      [-1360, 0, 0],       // West City Interchange (y = 0)
      [-1360, 5, 380],
      [-1360, 14, 780],
      [-1230, 22, 1110],
      [-920, 27, 1240],
      [-460, 30, 1240],
      [0, 30, 1240],       // North Mountain Pass Junction (y = 30)
      [340, 29, 1240],
      [680, 28, 1240],     // North Forest Spur Junction (y = 28)
      [1040, 25, 1240],
      [1290, 21, 1100],
      [1380, 17, 760],
      [1380, 14, 380],
      [1380, 12, 0],       // East Forest Main Interchange (y = 12)
      [1380, 8, -380],
      [1360, 3, -720],
      [1160, 0, -940],
      [880, 0, -980],
      [620, 0, -980],      // South Forest & Lake Junction (y = 0)
      [140, 0, -980],
      [-360, 0, -980],     // South Harbor Causeway Junction (y = 0)
      [-860, 0, -980],
      [-1190, 0, -940],
    ],
    true,
    5.5,
    14.5, // 29 m wide divided expressway
    20,
    true,
    true,
    true,
  );

  // Helper to read exact height of a parent route at a junction so T-junctions match to 0.001 m
  const sampleRouteHeight = (route: SplineRoute, x: number, z: number): number => {
    let best = route.samples[0];
    let bestD2 = Infinity;
    for (const s of route.samples) {
      const d2 = (s.x - x) ** 2 + (s.z - z) ** 2;
      if (d2 < bestD2) {
        bestD2 = d2;
        best = s;
      }
    }
    return best.y;
  };

  const yWestHwy = sampleRouteHeight(ringRoute, -1360, 0);
  const yNorthMtnHwy = sampleRouteHeight(ringRoute, 0, 1240);
  const yNorthForHwy = sampleRouteHeight(ringRoute, 680, 1240);
  const yEastHwy = sampleRouteHeight(ringRoute, 1380, 0);
  const ySouthForHwy = sampleRouteHeight(ringRoute, 620, -980);
  const ySouthCauseway = sampleRouteHeight(ringRoute, -360, -980);

  // 2. Kuzey Dağ Drift Geçidi (~5.4 km Dedicated Winding Touge Drift Pass):
  //    Every 180° hairpin uses a rounded 3-point U-arc (minR >= 30 m > 24 m embankment width)
  //    so neither the 19 m asphalt ribbon nor the side embankments ever fold or gap!
  const mountainRoute = buildSplineRoute(
    'mountain-pass',
    [
      [-360, 0, 234],      // Overlaps cleanly into Grand Central Boulevard (x = -360, z = 240)
      [-360, 0, 260],      // Straight level launch out of City North Gate
      [-360, 3, 308],
      [-505, 11, 355],     // Entry S-curve left
      [-715, 20, 325],     // Entry S-curve right
      [-940, 30, 355],     // Hairpin 1 Entry
      [-1065, 38, 418],    // Hairpin 1 Apex — West Foothill 180° drift hairpin
      [-970, 45, 495],     // Hairpin 1 Exit
      [-750, 53, 520],     // Uphill rhythmic S-link
      [-535, 61, 490],     // Hairpin 2 Entry
      [-415, 68, 555],     // Hairpin 2 Apex — Central Ridge 180° drift hairpin
      [-505, 75, 635],     // Hairpin 2 Exit
      [-745, 83, 665],     // Alpine S-sweep West
      [-965, 90, 695],     // Hairpin 3 Entry
      [-1075, 95, 770],    // Hairpin 3 Apex — West Alpine Peak 180° drift hairpin
      [-965, 99, 845],     // Hairpin 3 Exit
      [-735, 102, 860],    // High ridge S-bend 1
      [-505, 104, 815],    // High ridge S-bend 2
      [-275, 105.5, 845],  // High ridge S-bend 3
      [-55, 106, 792],     // Level entry onto Summit Drift Plaza
      [65, 106, 785],      // Summit Drift Plaza Center (flat 106 m tabletop!)
      [185, 106, 785],     // Level exit off Summit Drift Plaza (zero height step at rim!)
      [365, 98, 765],      // Hairpin 4 Entry
      [475, 90, 825],      // Hairpin 4 Apex — East Cliff 180° downhill hairpin
      [385, 81, 895],      // Hairpin 4 Exit
      [165, 72, 920],      // Downhill S-transition West
      [25, 64, 978],       // Hairpin 5 Apex — Central Gorge 180° downhill hairpin
      [135, 56, 1048],     // Hairpin 5 Exit
      [345, 48, 1068],     // Hairpin 6 Entry
      [445, 41, 1128],     // Hairpin 6 Apex — Lower North-East 180° hairpin
      [335, 35, 1182],     // Hairpin 6 Exit
      [135, 31.5, 1168],   // Final fast drift kink
      [10, yNorthMtnHwy, 1204],
      [0, yNorthMtnHwy, 1224],
      [0, yNorthMtnHwy, 1242], // Tucks seamlessly under North Ring Highway centerline
    ],
    false,
    3.8,
    9.5, // 19 m wide drift-friendly touge asphalt
    32,  // smooth cut-and-fill slope
    false,
    true,
    true,
  );
  const summitLookout = {
    x: 65,
    y: sampleRouteHeight(mountainRoute, 65, 785),
    z: 785,
    radius: 38,
  };

  // 3. Doğu Ana Orman Yolu (City East Gate (120, 0, y=0) -> Crossroads (820, 60, y=22) -> East Highway (1380, 0, y=12))
  const forestMain = buildSplineRoute(
    'forest-main',
    [
      [114, 0, 0],
      [145, 0, 0],
      [225, 3, 12],
      [365, 11, 88],
      [535, 17, -68],
      [690, 20, 18],
      [820, 22, 60],       // Forest Crossroads
      [975, 19, 32],
      [1120, 15, -48],
      [1265, 13, -12],
      [1362, yEastHwy, 0],
      [1382, yEastHwy, 0],
    ],
    false,
    5,
    8.5,
    18,
    false,
    false,
    false,
  );

  const yCrossroads = sampleRouteHeight(forestMain, 820, 60);

  // 4. Kuzey Orman Sırt Yolu (Forest Crossroads (820, 60) -> North Ring Highway (680, 1240))
  const forestNorth = buildSplineRoute(
    'forest-north',
    [
      [820, yCrossroads, 58],
      [820, yCrossroads, 80],
      [805, 24, 175],
      [695, 27, 345],
      [735, 31, 535],
      [875, 32, 720],
      [835, 30, 920],
      [710, 29, 1090],
      [680, yNorthForHwy, 1222],
      [680, yNorthForHwy, 1242],
    ],
    false,
    5,
    8,
    17,
    false,
    false,
    false,
  );

  // 5. Güney Orman & Göl Yolu (Forest Crossroads (820, 60) -> Lakeside -> South Coastal Highway (620, -980))
  const forestSouth = buildSplineRoute(
    'forest-south',
    [
      [820, yCrossroads, 62],
      [820, yCrossroads, 40],
      [855, 19, -75],
      [915, 14, -245],
      [785, 8, -395],
      [675, 5, -525],      // Scenic sweep right past the Forest Lake!
      [725, 4, -695],
      [645, 1.5, -845],
      [620, ySouthForHwy, -962],
      [620, ySouthForHwy, -982],
    ],
    false,
    5,
    8,
    17,
    false,
    false,
    false,
  );

  // 6. Batı Otoban Bağlantı Bulvarı (City West Gate (-840, 0) -> West Highway (-1360, 0))
  const westConnector = buildSplineRoute(
    'west-connector',
    [
      [-834, 0, 0],
      [-1010, 0, 0],
      [-1190, 0, 0],
      [-1362, yWestHwy, 0],
    ],
    false,
    6,
    11,
    16,
    true,
    true,
    true,
  );

  // 7. Güney Sahil Köprüsü / Bağlantısı (City Waterfront (-360, -720) -> South Coastal Highway (-360, -980))
  const southCauseway = buildSplineRoute(
    'south-causeway',
    [
      [-360, 0, -714],
      [-360, 0.3, -805],
      [-360, 0.3, -895],
      [-360, ySouthCauseway, -962],
      [-360, ySouthCauseway, -982],
    ],
    false,
    6,
    11,
    12,
    true,
    true,
    true,
  );

  return {
    routes: [ringRoute, mountainRoute, forestMain, forestNorth, forestSouth, westConnector, southCauseway],
    ringRoute,
    mountainRoute,
    summitLookout,
  };
}

interface RoadSegment {
  x0: number;
  y0: number;
  z0: number;
  dx: number;
  dy: number;
  dz: number;
  lenSq: number;
  halfWidth: number;
  vergeWidth: number;
}

class SpatialRoadIndex {
  private readonly cellSize = 64;
  private readonly buckets = new Map<string, RoadSegment[]>();

  addRoute(route: SplineRoute): void {
    const { samples, closed, halfWidth, vergeWidth } = route;
    const segCount = closed ? samples.length : samples.length - 1;
    for (let i = 0; i < segCount; i += 1) {
      const a = samples[i];
      const b = samples[(i + 1) % samples.length];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dz = b.z - a.z;
      const lenSq = Math.max(1e-4, dx * dx + dz * dz);
      const seg: RoadSegment = { x0: a.x, y0: a.y, z0: a.z, dx, dy, dz, lenSq, halfWidth, vergeWidth };

      const reach = halfWidth + vergeWidth + 18;
      const minCx = Math.floor((Math.min(a.x, b.x) - reach) / this.cellSize);
      const maxCx = Math.floor((Math.max(a.x, b.x) + reach) / this.cellSize);
      const minCz = Math.floor((Math.min(a.z, b.z) - reach) / this.cellSize);
      const maxCz = Math.floor((Math.max(a.z, b.z) + reach) / this.cellSize);
      for (let cx = minCx; cx <= maxCx; cx += 1) {
        for (let cz = minCz; cz <= maxCz; cz += 1) {
          const key = `${cx},${cz}`;
          let arr = this.buckets.get(key);
          if (!arr) {
            arr = [];
            this.buckets.set(key, arr);
          }
          arr.push(seg);
        }
      }
    }
  }

  /**
   * Carves/raises natural terrain height at (x, z) using exact continuous segment projection.
   * Holds a recessed trench (`roadY - 0.55 m`) across `halfWidth + 13 m` (wider than the 10 m
   * landscape triangle diagonal!) so NO mountain triangle can ever poke up through any road!
   */
  carvedHeight(
    x: number,
    z: number,
    summit: { x: number; y: number; z: number; radius: number },
  ): { y: number; roadProximity: number } {
    let baseY = naturalTerrainHeight(x, z);
    let roadProximity = 0;

    // Summit scenic overlook terrace carving (recessed 0.35 m under the paved summit pad)
    const sumDist = Math.hypot(x - summit.x, z - summit.z);
    if (sumDist < summit.radius + 36) {
      const w = 1 - smoothstep(sumDist, summit.radius + 10, summit.radius + 36);
      baseY = baseY * (1 - w) + (summit.y - 0.38) * w;
      roadProximity = Math.max(roadProximity, w);
    }

    const key = `${Math.floor(x / this.cellSize)},${Math.floor(z / this.cellSize)}`;
    const candidates = this.buckets.get(key);
    if (!candidates) return { y: baseY, roadProximity };

    let bestBlend = 0;
    let minBenchRecessedY = Infinity;
    let bestBlendTargetY = baseY;

    for (let i = 0; i < candidates.length; i += 1) {
      const seg = candidates[i];
      const t = Math.min(1, Math.max(0, ((x - seg.x0) * seg.dx + (z - seg.z0) * seg.dz) / seg.lenSq));
      const px = seg.x0 + seg.dx * t;
      const pz = seg.z0 + seg.dz * t;
      const d = Math.hypot(x - px, z - pz);
      const flatBench = seg.halfWidth + 14.0;
      const outer = flatBench + Math.max(20, seg.vergeWidth);
      if (d >= outer) continue;

      const roadY = seg.y0 + seg.dy * t;
      const recessedY = roadY - 0.88;
      if (d <= flatBench && recessedY < minBenchRecessedY) {
        minBenchRecessedY = recessedY;
      }
      const w = 1 - smoothstep(d, flatBench, outer);
      if (w > bestBlend || (w === bestBlend && recessedY < bestBlendTargetY)) {
        bestBlend = w;
        bestBlendTargetY = recessedY;
      }
    }

    if (bestBlend <= 0) return { y: baseY, roadProximity };
    const targetY = minBenchRecessedY < Infinity ? Math.min(minBenchRecessedY, bestBlendTargetY) : bestBlendTargetY;
    const y = baseY * (1 - bestBlend) + targetY * bestBlend;
    return { y, roadProximity: Math.max(roadProximity, bestBlend) };
  }
}

function buildSculptedLandscape(
  roadIndex: SpatialRoadIndex,
  summit: { x: number; y: number; z: number; radius: number },
): THREE.Mesh {
  const step = 10;
  const cols = Math.ceil((BOUNDS.maxX - BOUNDS.minX) / step) + 1;
  const rows = Math.ceil((BOUNDS.maxZ - BOUNDS.minZ) / step) + 1;
  const positions = new Float32Array(cols * rows * 3);
  const colors = new Float32Array(cols * rows * 3);

  const cSand = new THREE.Color('#c8be9d');
  const cUrban = new THREE.Color('#666d66');
  const cMeadow = new THREE.Color('#6b815b');
  const cForest = new THREE.Color('#476045');
  const cRock = new THREE.Color('#77756d');
  const cAlpine = new THREE.Color('#aba9a2');
  const cSnow = new THREE.Color('#e2e7e8');
  const cShoulder = new THREE.Color('#6c7168');
  const tmp = new THREE.Color();

  for (let r = 0; r < rows; r += 1) {
    const z = BOUNDS.minZ + r * step;
    for (let c = 0; c < cols; c += 1) {
      const x = BOUNDS.minX + c * step;
      const idx = (r * cols + c) * 3;
      const { y, roadProximity } = roadIndex.carvedHeight(x, z, summit);
      positions[idx] = x;
      positions[idx + 1] = y;
      positions[idx + 2] = z;

      // Biome vertex coloring
      const isUrban = x >= -880 && x <= 145 && z >= -745 && z <= 255;
      if (isUrban) {
        tmp.copy(cUrban);
      } else if (y < 0.9 && z < -700) {
        tmp.copy(cSand);
      } else if (y > 112) {
        tmp.copy(cAlpine).lerp(cSnow, smoothstep(y, 112, 145));
      } else if (y > 46) {
        tmp.copy(cMeadow).lerp(cRock, smoothstep(y, 46, 86));
      } else if (x > 160) {
        const forestShade = smoothstep(x, 160, 420);
        tmp.copy(cMeadow).lerp(cForest, forestShade * 0.82);
      } else {
        tmp.copy(cMeadow);
      }

      if (roadProximity > 0.35 && !isUrban) {
        tmp.lerp(cShoulder, (roadProximity - 0.35) * 0.65);
      }

      colors[idx] = tmp.r;
      colors[idx + 1] = tmp.g;
      colors[idx + 2] = tmp.b;
    }
  }

  const indices: number[] = [];
  for (let r = 0; r < rows - 1; r += 1) {
    for (let c = 0; c < cols - 1; c += 1) {
      const a = r * cols + c;
      const b = a + 1;
      const d = a + cols;
      const e = d + 1;
      indices.push(a, d, b, b, d, e);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();

  const mesh = new THREE.Mesh(
    geom,
    new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.96, metalness: 0.01 }),
  );
  mesh.name = 'openworld-landscape';
  mesh.receiveShadow = true;
  mesh.userData.castsShadow = false;
  return mesh;
}

function buildRibbonMesh(
  samples: readonly RoadSample[],
  closed: boolean,
  offsetLeft: number,
  offsetRight: number,
  yLift: number,
  material: THREE.Material,
  uvLengthScale = 0.06,
  skipQuad?: (s0: RoadSample, s1: RoadSample) => boolean,
): THREE.Mesh {
  const count = samples.length;
  const ringCount = closed ? count + 1 : count;
  const positions = new Float32Array(ringCount * 2 * 3);
  const uvs = new Float32Array(ringCount * 2 * 2);
  const indices: number[] = [];
  let dist = 0;

  for (let i = 0; i < ringCount; i += 1) {
    const s = samples[i % count];
    let lx = s.x + s.rx * offsetLeft;
    let lz = s.z + s.rz * offsetLeft;
    let rx = s.x + s.rx * offsetRight;
    let rz = s.z + s.rz * offsetRight;

    if (i > 0) {
      const prev = samples[(i - 1) % count];
      const ds = Math.hypot(s.x - prev.x, s.z - prev.z);
      dist += ds;
      // Prevent inner-curve ribbon self-folding if curvature approaches offset radius
      if (!closed || i < ringCount - 1) {
        const prevBase = (i - 1) * 6;
        const plx = positions[prevBase];
        const plz = positions[prevBase + 2];
        const lAdvance = (lx - plx) * s.tx + (lz - plz) * s.tz;
        if (lAdvance < 0.05 * ds) {
          lx = plx + s.tx * 0.05 * ds;
          lz = plz + s.tz * 0.05 * ds;
        }
        const prx = positions[prevBase + 3];
        const prz = positions[prevBase + 5];
        const rAdvance = (rx - prx) * s.tx + (rz - prz) * s.tz;
        if (rAdvance < 0.05 * ds) {
          rx = prx + s.tx * 0.05 * ds;
          rz = prz + s.tz * 0.05 * ds;
        }
      }
    }
    const baseP = i * 6;
    positions[baseP] = lx;
    positions[baseP + 1] = s.y + yLift;
    positions[baseP + 2] = lz;

    positions[baseP + 3] = rx;
    positions[baseP + 4] = s.y + yLift;
    positions[baseP + 5] = rz;

    const baseUv = i * 4;
    const v = dist * uvLengthScale;
    uvs[baseUv] = 0;
    uvs[baseUv + 1] = v;
    uvs[baseUv + 2] = Math.max(1, Math.round(Math.abs(offsetRight - offsetLeft) / 8));
    uvs[baseUv + 3] = v;

    if (i < ringCount - 1) {
      const nextS = samples[(i + 1) % count];
      if (!skipQuad || !skipQuad(s, nextS)) {
        const a = i * 2;
        const b = a + 1;
        const c = a + 2;
        const d = a + 3;
        indices.push(a, c, b, b, c, d);
      }
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  geom.computeVertexNormals();

  const mesh = new THREE.Mesh(geom, material);
  mesh.receiveShadow = true;
  mesh.userData.castsShadow = false;
  return mesh;
}

function buildSlopedEmbankmentMesh(
  samples: readonly RoadSample[],
  closed: boolean,
  innerOffset: number,
  outerOffset: number,
  innerLift: number,
  outerLift: number,
  material: THREE.Material,
): THREE.Mesh {
  const count = samples.length;
  const ringCount = closed ? count + 1 : count;
  const positions = new Float32Array(ringCount * 2 * 3);
  const indices: number[] = [];

  for (let i = 0; i < ringCount; i += 1) {
    const s = samples[i % count];
    let ix = s.x + s.rx * innerOffset;
    let iz = s.z + s.rz * innerOffset;
    let ox = s.x + s.rx * outerOffset;
    let oz = s.z + s.rz * outerOffset;
    if (i > 0 && (!closed || i < ringCount - 1)) {
      const prev = samples[(i - 1) % count];
      const ds = Math.hypot(s.x - prev.x, s.z - prev.z);
      const prevBase = (i - 1) * 6;
      const pix = positions[prevBase];
      const piz = positions[prevBase + 2];
      if ((ix - pix) * s.tx + (iz - piz) * s.tz < 0.04 * ds) {
        ix = pix + s.tx * 0.04 * ds;
        iz = piz + s.tz * 0.04 * ds;
      }
      const pox = positions[prevBase + 3];
      const poz = positions[prevBase + 5];
      if ((ox - pox) * s.tx + (oz - poz) * s.tz < 0.04 * ds) {
        ox = pox + s.tx * 0.04 * ds;
        oz = poz + s.tz * 0.04 * ds;
      }
    }
    const baseP = i * 6;
    positions[baseP] = ix;
    positions[baseP + 1] = s.y + innerLift;
    positions[baseP + 2] = iz;

    positions[baseP + 3] = ox;
    positions[baseP + 4] = s.y + outerLift;
    positions[baseP + 5] = oz;

    if (i < ringCount - 1) {
      const a = i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      if (outerOffset > innerOffset) {
        indices.push(a, c, b, b, c, d);
      } else {
        indices.push(a, b, c, b, d, c);
      }
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();

  const mesh = new THREE.Mesh(geom, material);
  mesh.receiveShadow = true;
  mesh.userData.castsShadow = false;
  return mesh;
}

function addSplineRoadsAndGuardrails(
  parent: THREE.Group,
  routes: readonly SplineRoute[],
  roadSurfaceMeshes: THREE.Mesh[],
  textures: OpenWorldTextures,
  materials: {
    roadPaintWhite: THREE.Material;
    roadPaintYellow: THREE.Material;
    guardrail: THREE.Material;
    shoulder: THREE.Material;
  },
  junctionPoints: Array<{ x: number; z: number; radius: number }>,
  wallSegments: Array<[number, number, number, number]>,
): void {
  const roadMat = new THREE.MeshStandardMaterial({
    map: textures.asphalt,
    roughness: 0.9,
    metalness: 0.03,
  });
  const hwyMat = new THREE.MeshStandardMaterial({
    map: textures.highwayAsphalt,
    roughness: 0.88,
    metalness: 0.04,
  });
  roadMat.userData.snowRoad = 'asphalt';
  hwyMat.userData.snowRoad = 'asphalt';

  const dashMatrices: THREE.Matrix4[] = [];
  const postMatrices: THREE.Matrix4[] = [];
  const dummy = new THREE.Object3D();

  const nearJunction = (x: number, z: number): boolean => {
    for (let i = 0; i < junctionPoints.length; i += 1) {
      const jp = junctionPoints[i];
      if ((x - jp.x) ** 2 + (z - jp.z) ** 2 < jp.radius * jp.radius) return true;
    }
    return false;
  };

  // Paved flared bellmouth aprons at every highway/city/forest/mountain T-junction & crossroads
  // so intersecting road ribbons blend cleanly without corner gaps!
  for (let ji = 0; ji < junctionPoints.length - 1; ji += 1) {
    const jp = junctionPoints[ji];
    let bestSample: RoadSample | null = null;
    let bestD2 = Infinity;
    for (const r of routes) {
      for (const s of r.samples) {
        const d2 = (s.x - jp.x) ** 2 + (s.z - jp.z) ** 2;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestSample = s;
        }
      }
    }
    const apronY = bestSample ? bestSample.y : 0;
    const apron = new THREE.Mesh(new THREE.CircleGeometry(jp.radius * 0.72, 28), roadMat);
    apron.rotation.x = -Math.PI / 2;
    apron.position.set(jp.x, apronY + 0.034, jp.z);
    apron.receiveShadow = true;
    apron.userData.castsShadow = false;
    parent.add(apron);
    roadSurfaceMeshes.push(apron);
  }

  for (const route of routes) {
    const hw = route.halfWidth;
    const isHwy = route.divided;

    // Gravel / paved shoulder strip + sloped embankment skirts that tuck cleanly into the recessed terrain shelf
    const shoulderMesh = buildRibbonMesh(route.samples, route.closed, -(hw + 2.2), hw + 2.2, 0.01, materials.shoulder, 0.04);
    const leftSkirt = buildSlopedEmbankmentMesh(route.samples, route.closed, -(hw + 2.1), -(hw + 14.5), 0.0, -0.98, materials.shoulder);
    const rightSkirt = buildSlopedEmbankmentMesh(route.samples, route.closed, hw + 2.1, hw + 14.5, 0.0, -0.98, materials.shoulder);
    parent.add(shoulderMesh, leftSkirt, rightSkirt);
    roadSurfaceMeshes.push(shoulderMesh);

    // Main asphalt surface (expressway sits 3 mm above side-road T-junctions so highway markings never z-fight)
    const asphaltMesh = buildRibbonMesh(route.samples, route.closed, -hw, hw, isHwy ? 0.039 : 0.035, isHwy ? hwyMat : roadMat, 0.055);
    parent.add(asphaltMesh);
    roadSurfaceMeshes.push(asphaltMesh);

    // Crisp outer edge lines (gapped cleanly across intersections & T-junctions so lines never cut across lanes!)
    const skipAtJunction = (s0: RoadSample, s1: RoadSample): boolean =>
      nearJunction(0.5 * (s0.x + s1.x), 0.5 * (s0.z + s1.z));
    parent.add(
      buildRibbonMesh(route.samples, route.closed, -(hw - 0.55), -(hw - 0.25), 0.052, materials.roadPaintWhite, 0.1, skipAtJunction),
      buildRibbonMesh(route.samples, route.closed, hw - 0.55, hw - 0.25, 0.052, materials.roadPaintWhite, 0.1, skipAtJunction),
    );

    if (isHwy) {
      // Double yellow center divider lines on divided highways (also gapped at interchanges!)
      parent.add(
        buildRibbonMesh(route.samples, route.closed, -0.38, -0.14, 0.054, materials.roadPaintYellow, 0.1, skipAtJunction),
        buildRibbonMesh(route.samples, route.closed, 0.14, 0.38, 0.054, materials.roadPaintYellow, 0.1, skipAtJunction),
      );
    }

    // Lane dashes along spline
    const dashStride = 3;
    for (let i = 0; i < route.samples.length; i += dashStride) {
      const s = route.samples[i];
      if (nearJunction(s.x, s.z)) continue;
      const yaw = Math.atan2(s.tx, s.tz);
      if (isHwy) {
        for (const laneOff of [-hw * 0.5, hw * 0.5]) {
          dummy.position.set(s.x + s.rx * laneOff, s.y + 0.055, s.z + s.rz * laneOff);
          dummy.rotation.set(0, yaw, 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          dashMatrices.push(dummy.matrix.clone());
        }
      } else {
        dummy.position.set(s.x, s.y + 0.055, s.z);
        dummy.rotation.set(0, yaw, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        dashMatrices.push(dummy.matrix.clone());
      }
    }

    // Segmented Armco guardrails (automatically gapped at every junction!)
    for (const side of [-1, 1] as const) {
      if (side === -1 && !route.guardrailLeft) continue;
      if (side === 1 && !route.guardrailRight) continue;
      const railOffset = side * (hw + 1.75);

      let run: RoadSample[] = [];
      const flushRun = (): void => {
        if (run.length >= 3) {
          const railPositions = new Float32Array(run.length * 2 * 3);
          const railIndices: number[] = [];
          for (let k = 0; k < run.length; k += 1) {
            const rs = run[k];
            const rx = rs.x + rs.rx * railOffset;
            const rz = rs.z + rs.rz * railOffset;
            const pBase = k * 6;
            railPositions[pBase] = rx;
            railPositions[pBase + 1] = rs.y + 0.32;
            railPositions[pBase + 2] = rz;
            railPositions[pBase + 3] = rx;
            railPositions[pBase + 4] = rs.y + 0.88;
            railPositions[pBase + 5] = rz;

            if (k % 2 === 0) {
              dummy.position.set(rx, rs.y + 0.44, rz);
              dummy.rotation.set(0, Math.atan2(rs.tx, rs.tz), 0);
              dummy.scale.set(1, 1, 1);
              dummy.updateMatrix();
              postMatrices.push(dummy.matrix.clone());
            }

            if (k < run.length - 1) {
              const next = run[k + 1];
              const nx = next.x + next.rx * railOffset;
              const nz = next.z + next.rz * railOffset;
              wallSegments.push([rx, rz, nx, nz]);

              const a = k * 2;
              const b = a + 1;
              const c = a + 2;
              const d = a + 3;
              if (side === 1) {
                railIndices.push(a, b, c, b, d, c);
              } else {
                railIndices.push(a, c, b, b, c, d);
              }
            }
          }
          const rg = new THREE.BufferGeometry();
          rg.setAttribute('position', new THREE.BufferAttribute(railPositions, 3));
          rg.setIndex(railIndices);
          rg.computeVertexNormals();
          const rm = new THREE.Mesh(rg, materials.guardrail);
          rm.material.side = THREE.DoubleSide;
          rm.castShadow = true;
          rm.receiveShadow = true;
          rm.userData.castsShadow = true;
          parent.add(rm);
        }
        run = [];
      };

      const total = route.closed ? route.samples.length + 1 : route.samples.length;
      for (let i = 0; i < total; i += 1) {
        const s = route.samples[i % route.samples.length];
        const rx = s.x + s.rx * railOffset;
        const rz = s.z + s.rz * railOffset;
        if (nearJunction(rx, rz)) {
          flushRun();
        } else {
          run.push(s);
        }
      }
      flushRun();
    }
  }

  if (dashMatrices.length > 0) {
    const dashes = new THREE.InstancedMesh(new THREE.BoxGeometry(0.22, 0.02, 4.6), materials.roadPaintWhite, dashMatrices.length);
    for (let i = 0; i < dashMatrices.length; i += 1) dashes.setMatrixAt(i, dashMatrices[i]);
    dashes.instanceMatrix.needsUpdate = true;
    dashes.userData.castsShadow = false;
    parent.add(dashes);
  }

  if (postMatrices.length > 0) {
    const posts = new THREE.InstancedMesh(new THREE.BoxGeometry(0.15, 0.9, 0.15), materials.guardrail, postMatrices.length);
    for (let i = 0; i < postMatrices.length; i += 1) posts.setMatrixAt(i, postMatrices[i]);
    posts.instanceMatrix.needsUpdate = true;
    posts.castShadow = true;
    posts.userData.castsShadow = true;
    parent.add(posts);
  }
}

function buildMetropolisDistrict(
  parent: THREE.Group,
  textures: OpenWorldTextures,
  colliders: WorldCollider[],
  ramps: Ramp[],
  roadSurfaceMeshes: THREE.Mesh[],
  materials: {
    sidewalk: THREE.Material;
    roadPaintWhite: THREE.Material;
    roadPaintYellow: THREE.Material;
    parkGrass: THREE.Material;
    plazaStone: THREE.Material;
  },
): { treeSpots: Array<[number, number, number]>; lampSpots: Array<[number, number, number, number]> } {
  const cityAsphalt = new THREE.MeshStandardMaterial({
    map: textures.asphalt,
    roughness: 0.91,
    metalness: 0.02,
  });
  cityAsphalt.userData.snowRoad = 'asphalt';

  const minCityX = CITY_X[0] - 18;
  const maxCityX = CITY_X[CITY_X.length - 1] + 18;
  const minCityZ = CITY_Z[0] - 18;
  const maxCityZ = CITY_Z[CITY_Z.length - 1] + 18;
  const spanX = maxCityX - minCityX;
  const spanZ = maxCityZ - minCityZ;
  const centerX = 0.5 * (minCityX + maxCityX);
  const centerZ = 0.5 * (minCityZ + maxCityZ);

  // Base urban concrete slab so blocks sit on crisp pavement
  const urbanBase = new THREE.Mesh(new THREE.PlaneGeometry(spanX, spanZ), materials.sidewalk);
  urbanBase.rotation.x = -Math.PI / 2;
  urbanBase.position.set(centerX, 0.015, centerZ);
  urbanBase.receiveShadow = true;
  urbanBase.userData.castsShadow = false;
  parent.add(urbanBase);
  roadSurfaceMeshes.push(urbanBase);

  const dashMatrices: THREE.Matrix4[] = [];
  const dummy = new THREE.Object3D();
  const lampSpots: Array<[number, number, number, number]> = [];
  const treeSpots: Array<[number, number, number]> = [];

  // North-South Avenues
  for (const ax of CITY_X) {
    const isGrandBlvd = ax === -360;
    const width = isGrandBlvd ? 30 : 22;
    const road = new THREE.Mesh(new THREE.PlaneGeometry(width, spanZ), cityAsphalt);
    road.rotation.x = -Math.PI / 2;
    road.position.set(ax, 0.036, centerZ);
    road.receiveShadow = true;
    road.userData.castsShadow = false;
    parent.add(road);
    roadSurfaceMeshes.push(road);

    for (let s = 0; s < CITY_Z.length - 1; s += 1) {
      const z0 = CITY_Z[s] + 22;
      const z1 = CITY_Z[s + 1] - 22;
      if (isGrandBlvd) {
        // Planted boulevard median islands (skip right next to roundabout)
        const midZ = 0.5 * (z0 + z1);
        if (Math.abs(midZ - CENTRAL_ROUNDABOUT.z) > 65) {
          const medianLen = z1 - z0 - 24;
          const median = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.18, medianLen), materials.sidewalk);
          median.position.set(ax, 0.09, midZ);
          median.receiveShadow = true;
          parent.add(median);
          const strip = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.21, medianLen - 2), materials.parkGrass);
          strip.position.set(ax, 0.1, midZ);
          parent.add(strip);
          for (let tz = z0 + 24; tz <= z1 - 24; tz += 38) {
            treeSpots.push([ax, 0, tz]);
          }
        }
        for (let z = z0; z <= z1; z += 14) {
          for (const lane of [-7.5, 7.5]) {
            dummy.position.set(ax + lane, 0.052, z);
            dummy.rotation.set(0, 0, 0);
            dummy.scale.set(1, 1, 1);
            dummy.updateMatrix();
            dashMatrices.push(dummy.matrix.clone());
          }
        }
      } else {
        for (let z = z0; z <= z1; z += 14) {
          dummy.position.set(ax, 0.052, z);
          dummy.rotation.set(0, 0, 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          dashMatrices.push(dummy.matrix.clone());
        }
      }

      // Avenue street lamps & sidewalk trees
      for (let z = z0 + 18; z <= z1 - 18; z += 56) {
        lampSpots.push([ax - width * 0.5 - 2.2, 0, z, Math.PI / 2]);
        lampSpots.push([ax + width * 0.5 + 2.2, 0, z + 24, -Math.PI / 2]);
      }
    }
  }

  // East-West Avenues
  for (const az of CITY_Z) {
    const isMainBlvd = az === 0 || az === -720;
    const width = isMainBlvd ? 26 : 22;
    const road = new THREE.Mesh(new THREE.PlaneGeometry(spanX, width), cityAsphalt);
    road.rotation.x = -Math.PI / 2;
    road.position.set(centerX, 0.038, az);
    road.receiveShadow = true;
    road.userData.castsShadow = false;
    parent.add(road);
    roadSurfaceMeshes.push(road);

    for (let s = 0; s < CITY_X.length - 1; s += 1) {
      const x0 = CITY_X[s] + 22;
      const x1 = CITY_X[s + 1] - 22;
      for (let x = x0; x <= x1; x += 14) {
        if (Math.hypot(x - CENTRAL_ROUNDABOUT.x, az - CENTRAL_ROUNDABOUT.z) < CENTRAL_ROUNDABOUT.outerR + 8) continue;
        dummy.position.set(x, 0.054, az);
        dummy.rotation.set(0, Math.PI / 2, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        dashMatrices.push(dummy.matrix.clone());
      }
      for (let x = x0 + 22; x <= x1 - 22; x += 62) {
        treeSpots.push([x, 0, az + width * 0.5 + 3.8]);
        if (az !== -720) treeSpots.push([x + 18, 0, az - width * 0.5 - 3.8]);
      }
      for (let x = x0 + 20; x <= x1 - 20; x += 58) {
        if (Math.hypot(x - CENTRAL_ROUNDABOUT.x, az - CENTRAL_ROUNDABOUT.z) < CENTRAL_ROUNDABOUT.outerR + 12) continue;
        lampSpots.push([x, 0, az - width * 0.5 - 2.2, 0]);
        lampSpots.push([x + 26, 0, az + width * 0.5 + 2.2, Math.PI]);
      }
    }
  }

  // Central Drift Roundabout & Obelisk Monument at (-360, -240)
  const roundaboutApron = new THREE.Mesh(new THREE.CircleGeometry(CENTRAL_ROUNDABOUT.outerR, 48), cityAsphalt);
  roundaboutApron.rotation.x = -Math.PI / 2;
  roundaboutApron.position.set(CENTRAL_ROUNDABOUT.x, 0.042, CENTRAL_ROUNDABOUT.z);
  roundaboutApron.receiveShadow = true;
  roundaboutApron.userData.castsShadow = false;
  parent.add(roundaboutApron);

  const island = new THREE.Mesh(
    new THREE.CylinderGeometry(CENTRAL_ROUNDABOUT.islandR, CENTRAL_ROUNDABOUT.islandR + 0.6, 0.45, 36),
    materials.plazaStone,
  );
  island.position.set(CENTRAL_ROUNDABOUT.x, 0.22, CENTRAL_ROUNDABOUT.z);
  island.receiveShadow = true;
  parent.add(island);

  const islandTurf = new THREE.Mesh(
    new THREE.CylinderGeometry(CENTRAL_ROUNDABOUT.islandR - 1.4, CENTRAL_ROUNDABOUT.islandR - 1.4, 0.14, 32),
    materials.parkGrass,
  );
  islandTurf.position.set(CENTRAL_ROUNDABOUT.x, 0.48, CENTRAL_ROUNDABOUT.z);
  parent.add(islandTurf);

  const monument = new THREE.Mesh(
    new THREE.ConeGeometry(2.6, 17, 4),
    new THREE.MeshStandardMaterial({ color: '#c8dfd0', roughness: 0.24, metalness: 0.72 }),
  );
  monument.position.set(CENTRAL_ROUNDABOUT.x, 8.9, CENTRAL_ROUNDABOUT.z);
  monument.rotation.y = Math.PI / 4;
  monument.castShadow = true;
  parent.add(monument);
  colliders.push({
    x: CENTRAL_ROUNDABOUT.x,
    z: CENTRAL_ROUNDABOUT.z,
    halfX: CENTRAL_ROUNDABOUT.islandR * 0.72,
    halfZ: CENTRAL_ROUNDABOUT.islandR * 0.72,
  });

  // Coastal Waterfront Boardwalk & Seawall along z = -745
  const boardwalk = new THREE.Mesh(new THREE.BoxGeometry(spanX + 80, 0.6, 18), materials.plazaStone);
  boardwalk.position.set(centerX, 0.05, -746);
  boardwalk.receiveShadow = true;
  boardwalk.userData.castsShadow = false;
  parent.add(boardwalk);
  for (let x = minCityX; x <= maxCityX; x += 36) {
    if (Math.abs(x - -360) < 22) continue; // Keep South Causeway entrance open!
    treeSpots.push([x, 0.35, -742]);
  }

  if (dashMatrices.length > 0) {
    const dashes = new THREE.InstancedMesh(new THREE.BoxGeometry(0.22, 0.02, 4.4), materials.roadPaintWhite, dashMatrices.length);
    for (let i = 0; i < dashMatrices.length; i += 1) dashes.setMatrixAt(i, dashMatrices[i]);
    dashes.instanceMatrix.needsUpdate = true;
    dashes.userData.castsShadow = false;
    parent.add(dashes);
  }

  // Build the 16 Urban Superblocks (4 cols × 4 rows)
  const rng = seededRandom(2026);
  const highriseEntries: Array<{ x: number; y: number; z: number; w: number; h: number; d: number; color: THREE.Color }> = [];
  const midriseEntries: Array<{ x: number; y: number; z: number; w: number; h: number; d: number; color: THREE.Color }> = [];
  const solidAccentEntries: Array<{ x: number; y: number; z: number; w: number; h: number; d: number; color: THREE.Color }> = [];

  const glassTints = ['#9bc0cc', '#b8d3cf', '#8daab8', '#c6d1c6', '#a2b8c4'];
  const midriseTints = ['#b8b2a2', '#8d9b95', '#a69a88', '#788884', '#c5bca9', '#94897c'];

  for (let row = 0; row < CITY_Z.length - 1; row += 1) {
    for (let col = 0; col < CITY_X.length - 1; col += 1) {
      const bx0 = CITY_X[col] + 21;
      const bx1 = CITY_X[col + 1] - 21;
      const bz0 = CITY_Z[row] + 21;
      const bz1 = CITY_Z[row + 1] - 21;
      const bcx = 0.5 * (bx0 + bx1);
      const bcz = 0.5 * (bz0 + bz1);

      // Special Block 1: Harbor Drift & Stunt Arena (col = 0, row = 0: [-840..-600] × [-720..-480])
      if (col === 0 && row === 0) {
        const yard = new THREE.Mesh(new THREE.PlaneGeometry(bx1 - bx0, bz1 - bz0), cityAsphalt);
        yard.rotation.x = -Math.PI / 2;
        yard.position.set(bcx, 0.04, bcz);
        yard.receiveShadow = true;
        yard.userData.castsShadow = false;
        parent.add(yard);

        // Colorful shipping containers framing the drift arena
        const containerColors = ['#c84638', '#2e6f95', '#d69a2d', '#3b7a57'];
        for (let ci = 0; ci < 8; ci += 1) {
          const cx = bx0 + 18 + (ci % 4) * 46;
          const cz = ci < 4 ? bz0 + 10 : bz1 - 10;
          const colHex = containerColors[ci % containerColors.length];
          solidAccentEntries.push({ x: cx, y: 1.45, z: cz, w: 12.2, h: 2.9, d: 2.6, color: new THREE.Color(colHex) });
          if (ci % 2 === 0) {
            solidAccentEntries.push({ x: cx, y: 4.35, z: cz, w: 12.2, h: 2.9, d: 2.6, color: new THREE.Color(containerColors[(ci + 1) % 4]) });
          }
          colliders.push({ x: cx, z: cz, halfX: 6.05, halfZ: 1.28 });
        }

        // Dual stunt ramps in the harbor arena + one boulevard jump
        ramps.push(
          { center: new THREE.Vector3(bcx - 28, 0, bcz), direction: new THREE.Vector3(1, 0, 0), length: 18, halfWidth: 5.2, height: 2.6 },
          { center: new THREE.Vector3(bcx + 28, 0, bcz + 38), direction: new THREE.Vector3(-1, 0, 0), length: 18, halfWidth: 5.2, height: 2.6 },
        );
        continue;
      }

      // Special Block 2: Central Emerald Park (col = 2, row = 2: [-360..-120] × [-240..0])
      if (col === 2 && row === 2) {
        const park = new THREE.Mesh(new THREE.BoxGeometry(bx1 - bx0 - 8, 0.16, bz1 - bz0 - 8), materials.parkGrass);
        park.position.set(bcx, 0.08, bcz);
        park.receiveShadow = true;
        parent.add(park);

        const pavilion = new THREE.Mesh(new THREE.CylinderGeometry(16, 17, 0.25, 24), materials.plazaStone);
        pavilion.position.set(bcx, 0.18, bcz);
        pavilion.receiveShadow = true;
        parent.add(pavilion);

        for (let px = bx0 + 22; px <= bx1 - 22; px += 34) {
          for (let pz = bz0 + 22; pz <= bz1 - 22; pz += 34) {
            if (Math.hypot(px - bcx, pz - bcz) < 22) continue;
            treeSpots.push([px + (rng() - 0.5) * 8, 0.12, pz + (rng() - 0.5) * 8]);
          }
        }
        continue;
      }

      // Determine whether this block is in the Financial Skyscraper Core
      const isSkyscraperCore = (col === 1 || col === 2) && (row === 1 || row === 2);
      const subCols = 2;
      const subRows = 2;
      const cellW = (bx1 - bx0) / subCols;
      const cellD = (bz1 - bz0) / subRows;

      for (let sr = 0; sr < subRows; sr += 1) {
        for (let sc = 0; sc < subCols; sc += 1) {
          const cx = bx0 + (sc + 0.5) * cellW + (rng() - 0.5) * 10;
          const cz = bz0 + (sr + 0.5) * cellD + (rng() - 0.5) * 10;
          // Leave clearance around the central roundabout
          if (Math.hypot(cx - CENTRAL_ROUNDABOUT.x, cz - CENTRAL_ROUNDABOUT.z) < CENTRAL_ROUNDABOUT.outerR + 28) continue;

          if (isSkyscraperCore) {
            const w = 30 + rng() * 20;
            const d = 30 + rng() * 20;
            const h = 48 + rng() * 54;
            const tint = new THREE.Color(glassTints[Math.floor(rng() * glassTints.length)]);
            // Podium lobby
            solidAccentEntries.push({ x: cx, y: 3.2, z: cz, w: w + 6, h: 6.4, d: d + 6, color: new THREE.Color('#323b3d') });
            highriseEntries.push({ x: cx, y: h * 0.5, z: cz, w, h, d, color: tint });
            // Crown tier on tall towers
            if (h > 72) {
              highriseEntries.push({ x: cx, y: h + 6, z: cz, w: w * 0.66, h: 12, d: d * 0.66, color: tint });
            }
            colliders.push({ x: cx, z: cz, halfX: (w + 6) * 0.5, halfZ: (d + 6) * 0.5 });
          } else {
            const w = 26 + rng() * 24;
            const d = 24 + rng() * 24;
            const h = 15 + rng() * 28;
            const tint = new THREE.Color(midriseTints[Math.floor(rng() * midriseTints.length)]);
            midriseEntries.push({ x: cx, y: h * 0.5, z: cz, w, h, d, color: tint });
            solidAccentEntries.push({ x: cx, y: h + 0.45, z: cz, w: w + 0.8, h: 0.9, d: d + 0.8, color: new THREE.Color('#424845') });
            colliders.push({ x: cx, z: cz, halfX: w * 0.5, halfZ: d * 0.5 });
          }
        }
      }
    }
  }

  // Boulevard jump ramp on North-bound Grand Boulevard past Central Park
  ramps.push({
    center: new THREE.Vector3(-360, 0, 118),
    direction: new THREE.Vector3(0, 0, 1),
    length: 16,
    halfWidth: 4.5,
    height: 2.2,
  });

  const addInstancedBoxes = (
    entries: Array<{ x: number; y: number; z: number; w: number; h: number; d: number; color: THREE.Color }>,
    material: THREE.Material,
  ): void => {
    if (entries.length === 0) return;
    const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), material, entries.length);
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i];
      dummy.position.set(e.x, e.y, e.z);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(e.w, e.h, e.d);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      mesh.setColorAt(i, e.color);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData.castsShadow = true;
    parent.add(mesh);
  };

  addInstancedBoxes(
    highriseEntries,
    new THREE.MeshStandardMaterial({
      map: textures.windowHighrise,
      roughness: 0.24,
      metalness: 0.52,
    }),
  );
  addInstancedBoxes(
    midriseEntries,
    new THREE.MeshStandardMaterial({
      map: textures.windowMidrise,
      roughness: 0.68,
      metalness: 0.14,
    }),
  );
  addInstancedBoxes(
    solidAccentEntries,
    new THREE.MeshStandardMaterial({
      color: '#ffffff',
      roughness: 0.76,
      metalness: 0.18,
    }),
  );

  return { treeSpots, lampSpots };
}

function addRampMeshes(parent: THREE.Group, ramps: readonly Ramp[]): void {
  const rampMat = new THREE.MeshStandardMaterial({ color: '#d4a343', roughness: 0.78, metalness: 0.08 });
  for (const ramp of ramps) {
    const profile = new THREE.Shape([
      new THREE.Vector2(0, 0),
      new THREE.Vector2(ramp.length, 0),
      new THREE.Vector2(ramp.length, ramp.height),
    ]);
    const geometry = new THREE.ExtrudeGeometry(profile, { depth: ramp.halfWidth * 2, bevelEnabled: false });
    geometry.translate(-ramp.length / 2, 0, -ramp.halfWidth);
    const mesh = new THREE.Mesh(geometry, rampMat);
    mesh.rotation.y = Math.atan2(-ramp.direction.z, ramp.direction.x);
    mesh.position.set(ramp.center.x, ramp.center.y + 0.03, ramp.center.z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData.castsShadow = true;
    parent.add(mesh);
  }
}

function addSummitOverlookAndWaterBodies(
  parent: THREE.Group,
  summit: { x: number; y: number; z: number; radius: number },
  roadSurfaceMeshes: THREE.Mesh[],
  plazaMat: THREE.Material,
): void {
  // Summit Overlook paved terrace flush to the millimeter with the mountain pass asphalt (`y + 0.035`)
  const pad = new THREE.Mesh(new THREE.CylinderGeometry(summit.radius, summit.radius + 4, 0.36, 48), plazaMat);
  pad.position.set(summit.x, summit.y + 0.033 - 0.18, summit.z);
  pad.receiveShadow = true;
  pad.userData.castsShadow = false;
  parent.add(pad);
  roadSurfaceMeshes.push(pad);

  // Scenic wooden/steel viewing pergola on the southern rim of the summit pad
  const signBoard = makeHighwaySignTexture('ZİRVE DRİFT TERASI · 106M', '#1f3b2e', '#b8edc9');
  const signMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(9.5, 1.8),
    new THREE.MeshBasicMaterial({ map: signBoard, side: THREE.DoubleSide }),
  );
  signMesh.position.set(summit.x, summit.y + 4.2, summit.z - summit.radius + 3.5);
  parent.add(signMesh);

  const postMat = new THREE.MeshStandardMaterial({ color: '#6b7570', roughness: 0.45, metalness: 0.6 });
  for (const sx of [-4, 4]) {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, 4.4, 8), postMat);
    post.position.set(summit.x + sx, summit.y + 2.2, summit.z - summit.radius + 3.5);
    post.castShadow = true;
    post.userData.castsShadow = true;
    parent.add(post);
  }

  // Southern Coastal Sea (deep turquoise-slate ocean stretching across the south border)
  const sea = new THREE.Mesh(
    new THREE.PlaneGeometry(3400, 620),
    new THREE.MeshStandardMaterial({ color: '#214858', roughness: 0.14, metalness: 0.35 }),
  );
  sea.rotation.x = -Math.PI / 2;
  sea.position.set(0, -1.65, -1060);
  sea.userData.castsShadow = false;
  parent.add(sea);

  // East Forest Scenic Lake
  const lake = new THREE.Mesh(
    new THREE.CircleGeometry(118, 40),
    new THREE.MeshStandardMaterial({ color: '#285866', roughness: 0.12, metalness: 0.38 }),
  );
  lake.rotation.x = -Math.PI / 2;
  lake.scale.set(1.18, 0.92, 1);
  lake.position.set(495, 1.6, -455);
  lake.userData.castsShadow = false;
  parent.add(lake);
}

function makeHighwaySignTexture(text: string, bg: string, border: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 96;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = border;
  ctx.lineWidth = 5;
  ctx.strokeRect(4, 4, canvas.width - 8, canvas.height - 8);
  ctx.fillStyle = '#eff8f2';
  ctx.font = '700 30px Arial';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, canvas.width / 2, canvas.height / 2);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function addHighwayGatesAndGantries(parent: THREE.Group, ringRoute: SplineRoute): SpeedGate[] {
  const gateMaterial = new THREE.MeshStandardMaterial({
    color: '#49f0d0',
    emissive: '#16bfa2',
    emissiveIntensity: 1.4,
    metalness: 0.38,
    roughness: 0.25,
  });
  const gantrySteel = new THREE.MeshStandardMaterial({ color: '#6b7874', roughness: 0.46, metalness: 0.62 });

  const nearestSample = (tx: number, tz: number): RoadSample => {
    let best = ringRoute.samples[0];
    let bestD = Infinity;
    for (const s of ringRoute.samples) {
      const d = (s.x - tx) ** 2 + (s.z - tz) ** 2;
      if (d < bestD) {
        bestD = d;
        best = s;
      }
    }
    return best;
  };

  // 4 Speed Gates on the 4 fast straights of the 8.6 km Ring Expressway
  const gateAnchors: Array<[string, number, number]> = [
    ['west-hwy-gate', -1360, 220],
    ['north-hwy-gate', 360, 1240],
    ['east-hwy-gate', 1380, -260],
    ['south-hwy-gate', -660, -980],
  ];

  const labelTex = makeHighwaySignTexture('200 KM/SA  ·  ₺5.000', '#132e2c', '#56f1d2');
  const labelMat = new THREE.MeshBasicMaterial({ map: labelTex, side: THREE.DoubleSide });

  const gates: SpeedGate[] = gateAnchors.map(([id, gx, gz]) => {
    const s = nearestSample(gx, gz);
    const center = new THREE.Vector3(s.x, s.y, s.z);
    const direction = new THREE.Vector3(s.tx, 0, s.tz).normalize();
    const frame = new THREE.Group();
    frame.position.copy(center);
    frame.rotation.y = Math.atan2(direction.x, direction.z);

    const ring = new THREE.Mesh(new THREE.TorusGeometry(15.2, 0.44, 10, 64, Math.PI), gateMaterial);
    ring.position.y = 0.4;
    ring.castShadow = true;
    ring.userData.castsShadow = true;
    frame.add(ring);

    const label = new THREE.Mesh(new THREE.PlaneGeometry(9.2, 1.7), labelMat);
    label.position.set(0, 16.4, 0.08);
    label.userData.castsShadow = false;
    frame.add(label);

    parent.add(frame);
    return { id, center, direction, halfWidth: 15.0 };
  });

  // Overhead green highway direction gantries approaching major interchanges
  const gantrySpecs: Array<[number, number, string]> = [
    [-1360, -180, 'ŞEHİR MERKEZİ  ↗   |   ↑  KUZEY DAĞ GEÇİDİ'],
    [-220, 1240, 'ZİRVE YOLU (96M)  ↗   |   ↑  DOĞU ORMAN'],
    [1380, 190, 'DOĞU ORMAN YOLLARI  ↗   |   ↑  SAHİL OTOBANI'],
    [-140, -980, 'SAHİL KÖPRÜSÜ · ŞEHİR  ↗   |   ↑  BATI OTOBANI'],
  ];

  for (const [gx, gz, title] of gantrySpecs) {
    const s = nearestSample(gx, gz);
    const yaw = Math.atan2(s.tx, s.tz);
    const group = new THREE.Group();
    group.position.set(s.x, s.y, s.z);
    group.rotation.y = yaw;

    const span = s.halfWidth * 2 + 4.4;
    for (const side of [-1, 1]) {
      const pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.26, 7.6, 8), gantrySteel);
      pillar.position.set(side * span * 0.5, 3.8, 0);
      pillar.castShadow = true;
      pillar.userData.castsShadow = true;
      group.add(pillar);
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(span + 0.6, 0.36, 0.36), gantrySteel);
    beam.position.set(0, 7.4, 0);
    beam.castShadow = true;
    beam.userData.castsShadow = true;
    group.add(beam);

    const boardTex = makeHighwaySignTexture(title, '#1c563d', '#d6eadf');
    const board = new THREE.Mesh(
      new THREE.PlaneGeometry(13.5, 2.2),
      new THREE.MeshBasicMaterial({ map: boardTex, side: THREE.DoubleSide }),
    );
    board.position.set(0, 7.4, 0.24);
    board.userData.castsShadow = false;
    group.add(board);

    parent.add(group);
  }

  return gates;
}

function addForestsRocksAndStreetlights(
  parent: THREE.Group,
  roadIndex: SpatialRoadIndex,
  heights: HeightGrid,
  summit: { x: number; y: number; z: number; radius: number },
  cityTreeSpots: Array<[number, number, number]>,
  lampSpots: Array<[number, number, number, number]>,
  ringRoute: SplineRoute,
  mountainRoute: SplineRoute,
): { streetLights: Float32Array; streetLampVisuals?: StreetLampVisuals } {
  const rng = seededRandom(8841);
  const dummy = new THREE.Object3D();

  // 1. Pine Forest & Mountain Conifers (~1,350 trees in 2 InstancedMesh draw calls!)
  const pinePositions: Array<{ x: number; y: number; z: number; scale: number; rot: number; tint: THREE.Color }> = [];
  const pinePalette = ['#39543a', '#446143', '#2f4933', '#4d6948', '#3c5842'];

  const tryAddPine = (x: number, z: number, minScale: number, maxScale: number): void => {
    // Skip city interior and lake interior
    if (x > -900 && x < 155 && z > -760 && z < 260) return;
    if (Math.hypot((x - 495) / 132, (z + 455) / 105) < 1.05) return;
    const { y, roadProximity } = roadIndex.carvedHeight(x, z, summit);
    if (roadProximity > 0.26 || y < 0.8 || y > 116) return;
    pinePositions.push({
      x,
      y,
      z,
      scale: minScale + rng() * (maxScale - minScale),
      rot: rng() * Math.PI * 2,
      tint: new THREE.Color(pinePalette[Math.floor(rng() * pinePalette.length)]),
    });
  };

  // Dense East Woodland & Valley Pines
  for (let i = 0; i < 1350; i += 1) {
    const x = 165 + rng() * 1380;
    const z = -940 + rng() * 2180;
    tryAddPine(x, z, 0.85, 1.65);
  }
  // North Mountain Slopes & Touge Pines
  for (let i = 0; i < 850; i += 1) {
    const x = -1340 + rng() * 1650;
    const z = 275 + rng() * 1080;
    tryAddPine(x, z, 0.78, 1.48);
  }
  // West Highway Foothills & Scenery Pines
  for (let i = 0; i < 320; i += 1) {
    const x = -1580 + rng() * 680;
    const z = -720 + rng() * 1650;
    tryAddPine(x, z, 0.8, 1.4);
  }

  if (pinePositions.length > 0) {
    const trunkMat = new THREE.MeshStandardMaterial({ color: '#5c4633', roughness: 0.95, metalness: 0.01 });
    const needleMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.92, metalness: 0.01 });
    // Two stacked cones merged into one pine crown geometry so 1,500+ pines = 1 crown draw call!
    const lowerCone = new THREE.ConeGeometry(3.1, 7.2, 7);
    lowerCone.translate(0, 5.4, 0);
    const upperCone = new THREE.ConeGeometry(2.2, 5.8, 7);
    upperCone.translate(0, 8.8, 0);
    const pineCrownGeom = mergeGeometries([lowerCone, upperCone], false)!;
    lowerCone.dispose();
    upperCone.dispose();

    const trunks = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.24, 0.36, 3.2, 6), trunkMat, pinePositions.length);
    const crowns = new THREE.InstancedMesh(pineCrownGeom, needleMat, pinePositions.length);

    for (let i = 0; i < pinePositions.length; i += 1) {
      const p = pinePositions[i];
      dummy.position.set(p.x, p.y + 1.4 * p.scale, p.z);
      dummy.rotation.set(0, p.rot, 0);
      dummy.scale.set(p.scale, p.scale, p.scale);
      dummy.updateMatrix();
      trunks.setMatrixAt(i, dummy.matrix);

      dummy.position.set(p.x, p.y, p.z);
      dummy.updateMatrix();
      crowns.setMatrixAt(i, dummy.matrix);
      crowns.setColorAt(i, p.tint);
    }
    trunks.instanceMatrix.needsUpdate = true;
    crowns.instanceMatrix.needsUpdate = true;
    if (crowns.instanceColor) crowns.instanceColor.needsUpdate = true;
    trunks.castShadow = true;
    crowns.castShadow = true;
    trunks.userData.castsShadow = true;
    crowns.userData.castsShadow = true;
    parent.add(trunks, crowns);
  }

  // 2. Deciduous Boulevard & Park Trees in the City
  if (cityTreeSpots.length > 0) {
    const cityTrunks = new THREE.InstancedMesh(
      new THREE.CylinderGeometry(0.16, 0.24, 2.8, 6),
      new THREE.MeshStandardMaterial({ color: '#6e5742', roughness: 0.94 }),
      cityTreeSpots.length,
    );
    const cityCrowns = new THREE.InstancedMesh(
      new THREE.IcosahedronGeometry(1.85, 1),
      new THREE.MeshStandardMaterial({ color: '#5c8258', roughness: 0.9 }),
      cityTreeSpots.length,
    );
    for (let i = 0; i < cityTreeSpots.length; i += 1) {
      const [x, y, z] = cityTreeSpots[i];
      const sc = 0.85 + (i % 5) * 0.09;
      dummy.position.set(x, y + 1.3 * sc, z);
      dummy.rotation.set(0, i * 0.7, 0);
      dummy.scale.set(sc, sc, sc);
      dummy.updateMatrix();
      cityTrunks.setMatrixAt(i, dummy.matrix);

      dummy.position.set(x, y + 3.6 * sc, z);
      dummy.scale.set(sc * 1.1, sc * 0.95, sc * 1.1);
      dummy.updateMatrix();
      cityCrowns.setMatrixAt(i, dummy.matrix);
    }
    cityTrunks.instanceMatrix.needsUpdate = true;
    cityCrowns.instanceMatrix.needsUpdate = true;
    cityTrunks.castShadow = true;
    cityCrowns.castShadow = true;
    cityTrunks.userData.castsShadow = true;
    cityCrowns.userData.castsShadow = true;
    parent.add(cityTrunks, cityCrowns);
  }

  // 3. Mountain Boulders & Cliff Outcrops
  const rockEntries: THREE.Matrix4[] = [];
  for (let i = 0; i < 240; i += 1) {
    const x = -1200 + rng() * 2650;
    const z = -600 + rng() * 1950;
    if (x > -890 && x < 150 && z > -750 && z < 250) continue;
    const { y, roadProximity } = roadIndex.carvedHeight(x, z, summit);
    if (roadProximity > 0.32 || y < 3) continue;
    const s = 1.2 + rng() * (y > 45 ? 4.2 : 2.1);
    dummy.position.set(x, y + s * 0.32, z);
    dummy.rotation.set(rng() * 0.5, rng() * Math.PI * 2, rng() * 0.5);
    dummy.scale.set(s * 1.3, s * 0.82, s);
    dummy.updateMatrix();
    rockEntries.push(dummy.matrix.clone());
  }
  if (rockEntries.length > 0) {
    const rocks = new THREE.InstancedMesh(
      new THREE.DodecahedronGeometry(1, 0),
      new THREE.MeshStandardMaterial({ color: '#7b7970', roughness: 0.96, metalness: 0.02 }),
      rockEntries.length,
    );
    for (let i = 0; i < rockEntries.length; i += 1) rocks.setMatrixAt(i, rockEntries[i]);
    rocks.instanceMatrix.needsUpdate = true;
    rocks.castShadow = true;
    rocks.userData.castsShadow = true;
    parent.add(rocks);
  }

  // 4. Add Highway, Mountain Drift Pass & Summit Plaza Lamp Poles (with real light pools & cones!)
  for (let i = 0; i < ringRoute.samples.length; i += 14) {
    const s = ringRoute.samples[i];
    const side = (i / 14) % 2 === 0 ? 1 : -1;
    const lx = s.x + s.rx * (s.halfWidth + 2.4) * side;
    const lz = s.z + s.rz * (s.halfWidth + 2.4) * side;
    const yaw = Math.atan2(-s.rx * side, -s.rz * side);
    lampSpots.push([lx, s.y, lz, yaw]);
  }
  for (let i = 4; i < mountainRoute.samples.length - 4; i += 13) {
    const s = mountainRoute.samples[i];
    const side = Math.floor(i / 13) % 2 === 0 ? -1 : 1;
    const lx = s.x + s.rx * (s.halfWidth + 2.2) * side;
    const lz = s.z + s.rz * (s.halfWidth + 2.2) * side;
    lampSpots.push([lx, s.y, lz, Math.atan2(-s.rx * side, -s.rz * side)]);
  }
  for (let a = 0; a < 6; a += 1) {
    const ang = (a / 6) * Math.PI * 2;
    const lx = summit.x + Math.cos(ang) * (summit.radius - 2.5);
    const lz = summit.z + Math.sin(ang) * (summit.radius - 2.5);
    lampSpots.push([lx, summit.y, lz, Math.atan2(-Math.cos(ang), -Math.sin(ang))]);
  }

  const streetLights = new Float32Array(lampSpots.length * 3);
  let streetLampVisuals: StreetLampVisuals | undefined;

  if (lampSpots.length > 0) {
    const poleMat = new THREE.MeshStandardMaterial({ color: '#687571', roughness: 0.48, metalness: 0.62 });
    const headMat = new THREE.MeshStandardMaterial({
      color: '#f2f0de',
      emissive: '#ffdf9e',
      emissiveIntensity: 0.12,
      roughness: 0.28,
    });
    const poolMat = new THREE.MeshBasicMaterial({
      map: getStreetLampPoolTexture(),
      blending: THREE.AdditiveBlending,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      toneMapped: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const coneGeom = new THREE.ConeGeometry(3.8, 6.3, 12, 1, true);
    coneGeom.translate(0, -3.15, 0);
    const coneMat = new THREE.MeshBasicMaterial({
      map: getStreetLampConeTexture(),
      blending: THREE.AdditiveBlending,
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      depthWrite: false,
      toneMapped: false,
    });

    const poles = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.09, 0.14, 6.6, 6), poleMat, lampSpots.length);
    const arms = new THREE.InstancedMesh(new THREE.BoxGeometry(0.09, 0.09, 1.55), poleMat, lampSpots.length);
    const heads = new THREE.InstancedMesh(new THREE.BoxGeometry(0.38, 0.14, 1.05), headMat, lampSpots.length);
    const pools = new THREE.InstancedMesh(new THREE.PlaneGeometry(17.5, 17.5), poolMat, lampSpots.length);
    const cones = new THREE.InstancedMesh(coneGeom, coneMat, lampSpots.length);
    const slope = new THREE.Vector2();

    for (let i = 0; i < lampSpots.length; i += 1) {
      const [x, y, z, yaw] = lampSpots[i];
      const sinY = Math.sin(yaw);
      const cosY = Math.cos(yaw);

      dummy.position.set(x, y + 3.3, z);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      poles.setMatrixAt(i, dummy.matrix);

      dummy.position.set(x + sinY * 0.72, y + 6.56, z + cosY * 0.72);
      dummy.rotation.set(0, yaw, 0);
      dummy.updateMatrix();
      arms.setMatrixAt(i, dummy.matrix);

      const headX = x + sinY * 1.38;
      const headY = y + 6.50;
      const headZ = z + cosY * 1.38;
      dummy.position.set(headX, headY, headZ);
      dummy.rotation.set(0, yaw, 0);
      dummy.updateMatrix();
      heads.setMatrixAt(i, dummy.matrix);

      streetLights[i * 3] = headX;
      streetLights[i * 3 + 1] = headY - 0.15;
      streetLights[i * 3 + 2] = headZ;

      dummy.position.set(headX, headY - 0.08, headZ);
      dummy.rotation.set(0, yaw, 0);
      dummy.updateMatrix();
      cones.setMatrixAt(i, dummy.matrix);

      const poolX = x + sinY * 2.35;
      const poolZ = z + cosY * 2.35;
      const groundY = heights.sample(poolX, poolZ, slope) ?? y;
      dummy.position.set(poolX, groundY + 0.055, poolZ);
      // Lie horizontal on the road (-PI/2 on X) and tilt gently with sloped mountain roads.
      dummy.rotation.set(-Math.PI / 2 + Math.atan(slope.y), 0, -Math.atan(slope.x), 'XYZ');
      dummy.updateMatrix();
      pools.setMatrixAt(i, dummy.matrix);
    }

    poles.instanceMatrix.needsUpdate = true;
    arms.instanceMatrix.needsUpdate = true;
    heads.instanceMatrix.needsUpdate = true;
    pools.instanceMatrix.needsUpdate = true;
    cones.instanceMatrix.needsUpdate = true;
    poles.castShadow = true;
    poles.userData.castsShadow = true;
    arms.userData.castsShadow = false;
    heads.userData.castsShadow = false;
    pools.userData.castsShadow = false;
    cones.userData.castsShadow = false;
    pools.frustumCulled = false;
    cones.frustumCulled = false;
    pools.renderOrder = 2;
    cones.renderOrder = 3;
    pools.visible = false;
    cones.visible = false;
    parent.add(poles, arms, heads, pools, cones);

    streetLampVisuals = {
      headMaterial: headMat,
      baseEmissive: 0.10,
      litEmissive: 2.35,
      poolMesh: pools,
      poolMaterial: poolMat,
      maxPoolOpacity: 0.48,
      coneMesh: cones,
      coneMaterial: coneMat,
      maxConeOpacity: 0.15,
    };
  }

  return { streetLights, streetLampVisuals };
}

function batchOpenWorldStaticMeshes(root: THREE.Group, castsEnabled: boolean): void {
  root.updateMatrixWorld(true);
  const buckets = new Map<string, {
    material: THREE.Material;
    castsShadow: boolean;
    sources: THREE.Mesh[];
  }>();
  const box = new THREE.Box3();
  const center = new THREE.Vector3();

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || (mesh as THREE.InstancedMesh).isInstancedMesh || Array.isArray(mesh.material)) return;
    if (mesh.name === 'openworld-landscape') return;
    const castsShadow = mesh.userData.castsShadow === true;
    mesh.castShadow = castsEnabled && castsShadow;

    const geom = mesh.geometry;
    if (!geom.boundingBox) geom.computeBoundingBox();
    if (geom.boundingBox) {
      box.copy(geom.boundingBox).applyMatrix4(mesh.matrixWorld).getCenter(center);
    } else {
      center.setFromMatrixPosition(mesh.matrixWorld);
    }
    const cx = Math.floor(center.x / BATCH_CHUNK);
    const cz = Math.floor(center.z / BATCH_CHUNK);
    const attrs = Object.keys(geom.attributes).sort().map((k) => k + geom.attributes[k].itemSize).join(',');
    const key = `${mesh.material.uuid}|${castsShadow ? '1' : '0'}|${geom.index ? '1' : '0'}|${cx},${cz}|${attrs}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { material: mesh.material, castsShadow, sources: [] };
      buckets.set(key, bucket);
    }
    bucket.sources.push(mesh);
  });

  for (const bucket of buckets.values()) {
    if (bucket.sources.length < 2) continue;
    const clones: THREE.BufferGeometry[] = [];
    for (const src of bucket.sources) {
      const c = src.geometry.clone();
      c.applyMatrix4(src.matrixWorld);
      clones.push(c);
    }
    const merged = mergeGeometries(clones, false);
    for (const c of clones) c.dispose();
    if (!merged) continue;
    merged.computeBoundingBox();
    merged.computeBoundingSphere();
    const batched = new THREE.Mesh(merged, bucket.material);
    batched.castShadow = castsEnabled && bucket.castsShadow;
    batched.receiveShadow = true;
    batched.userData.castsShadow = bucket.castsShadow;
    root.add(batched);
    for (const src of bucket.sources) {
      src.removeFromParent();
      src.geometry.dispose();
    }
  }
}

export function createOpenWorld(settings: GameSettings): WorldData {
  const root = new THREE.Group();
  root.name = 'autodrom-open-world';
  const textures = getOpenWorldTextures();

  const sharedMaterials = {
    sidewalk: new THREE.MeshStandardMaterial({ color: '#9c9e93', roughness: 0.92, metalness: 0.02 }),
    plazaStone: new THREE.MeshStandardMaterial({ color: '#ada898', roughness: 0.88, metalness: 0.03 }),
    parkGrass: new THREE.MeshStandardMaterial({ color: '#5f7b53', roughness: 0.96, metalness: 0 }),
    shoulder: new THREE.MeshStandardMaterial({ color: '#6b6f67', roughness: 0.95, metalness: 0.01 }),
    roadPaintWhite: new THREE.MeshStandardMaterial({ color: '#e6e3d3', roughness: 0.76, metalness: 0.02 }),
    roadPaintYellow: new THREE.MeshStandardMaterial({ color: '#e5be57', roughness: 0.76, metalness: 0.02 }),
    guardrail: new THREE.MeshStandardMaterial({ color: '#c0c7ca', roughness: 0.42, metalness: 0.65 }),
  };
  sharedMaterials.roadPaintWhite.userData.snowRoad = 'paint';
  sharedMaterials.roadPaintYellow.userData.snowRoad = 'paint';

  const { routes, ringRoute, mountainRoute, summitLookout } = buildAllRoutes();
  const roadIndex = new SpatialRoadIndex();
  for (const r of routes) roadIndex.addRoute(r);

  const landscape = buildSculptedLandscape(roadIndex, summitLookout);
  root.add(landscape);

  const roadSurfaceMeshes: THREE.Mesh[] = [];
  const colliders: WorldCollider[] = [];
  const ramps: Ramp[] = [];
  const wallSegments: Array<[number, number, number, number]> = [];

  // Junction clearance zones (guardrails & lane dashes automatically open cleanly at every junction!)
  const junctionPoints: Array<{ x: number; z: number; radius: number }> = [
    { x: -1360, z: 0, radius: 30 },     // West Highway Interchange
    { x: 0, z: 1240, radius: 28 },      // North Mountain Pass Highway Junction
    { x: 680, z: 1240, radius: 28 },    // North Forest Spur Highway Junction
    { x: 1380, z: 0, radius: 30 },      // East Forest Main Highway Interchange
    { x: 620, z: -980, radius: 28 },    // South Forest Highway Junction
    { x: -360, z: -980, radius: 30 },   // South Harbor Causeway Junction
    { x: 820, z: 60, radius: 26 },      // East Forest Crossroads
    { x: -360, z: 240, radius: 28 },    // City -> Mountain Pass Gate
    { x: 120, z: 0, radius: 28 },       // City -> East Forest Gate
    { x: -840, z: 0, radius: 28 },      // City -> West Connector Gate
    { x: -360, z: -720, radius: 28 },   // City -> South Causeway Gate
    { x: summitLookout.x, z: summitLookout.z, radius: summitLookout.radius + 8 },
  ];

  addSplineRoadsAndGuardrails(root, routes, roadSurfaceMeshes, textures, sharedMaterials, junctionPoints, wallSegments);

  const { treeSpots, lampSpots } = buildMetropolisDistrict(
    root,
    textures,
    colliders,
    ramps,
    roadSurfaceMeshes,
    sharedMaterials,
  );

  addRampMeshes(root, ramps);
  addSummitOverlookAndWaterBodies(root, summitLookout, roadSurfaceMeshes, sharedMaterials.plazaStone);
  const speedGates = addHighwayGatesAndGantries(root, ringRoute);

  // Populate HeightGrid (3 m cells) from carved landscape + drivable road/plaza surfaces first
  // so streetlamp light pools can sit flush on sloped mountain & highway asphalt.
  root.updateMatrixWorld(true);
  const heights = new HeightGrid(BOUNDS, HEIGHT_CELL);
  forEachWorldTriangle(landscape, (a, b, c) => heights.addTriangle(a, b, c));
  for (const surface of roadSurfaceMeshes) {
    forEachWorldTriangle(surface, (a, b, c) => heights.addTriangle(a, b, c));
  }
  heights.fillGaps(0, 6);

  const { streetLights, streetLampVisuals } = addForestsRocksAndStreetlights(
    root,
    roadIndex,
    heights,
    summitLookout,
    treeSpots,
    lampSpots,
    ringRoute,
    mountainRoute,
  );

  // Populate WallGrid (1.5 m cells) for highway & mountain guardrails, then guarantee 100% open road corridors
  const wallGrid = new WallGrid(BOUNDS, WALL_CELL);
  const groundAt = (x: number, z: number): number => heights.sample(x, z) ?? 0;
  const wa = new THREE.Vector3();
  const wb = new THREE.Vector3();
  const wc = new THREE.Vector3();
  const wd = new THREE.Vector3();
  for (const [x0, z0, x1, z1] of wallSegments) {
    const y0 = groundAt(x0, z0);
    const y1 = groundAt(x1, z1);
    wa.set(x0, y0, z0);
    wb.set(x1, y1, z1);
    wc.set(x1, y1 + 1.0, z1);
    wd.set(x0, y0 + 1.0, z0);
    wallGrid.addWallTriangle(wa, wb, wc, groundAt, 1.5);
    wallGrid.addWallTriangle(wa, wc, wd, groundAt, 1.5);
  }

  // Guarantee every road centerline/lanes and junction apron is 100% open while preserving
  // the outer guardrail walls at `halfWidth + 1.75 m` (`clear` radius = `halfWidth - 0.35 m`).
  for (const route of routes) {
    const safeLaneClear = Math.max(3, route.halfWidth - 0.35);
    for (let i = 0; i < route.samples.length; i += 2) {
      const s = route.samples[i];
      wallGrid.clear(s.x, s.z, safeLaneClear);
    }
  }
  for (const jp of junctionPoints) {
    wallGrid.clear(jp.x, jp.z, jp.radius - 2);
  }

  // Spawn on Grand Central Boulevard facing North toward the Roundabout Monument, Skyscrapers & North Mountains
  const spawn = new THREE.Vector3(-360, 0, -400);
  spawn.y = groundAt(spawn.x, spawn.z);
  wallGrid.clear(spawn.x, spawn.z, 12);

  const castsEnabled = settings.shadows && settings.quality !== 'low';
  const worldBounds = {
    minX: BOUNDS.minX + 18,
    maxX: BOUNDS.maxX - 18,
    minZ: BOUNDS.minZ + 18,
    maxZ: BOUNDS.maxZ - 18,
  };
  const minimapCanvas = bakeOpenWorldMinimap(routes, colliders, worldBounds);
  batchOpenWorldStaticMeshes(root, castsEnabled);

  return {
    root,
    colliders,
    spawn,
    spawnYaw: 0,
    speedGates,
    ramps,
    bounds: worldBounds,
    minimapCanvas,
    minimapBounds: worldBounds,
    streetLights,
    streetLampVisuals,
    terrain: heights,
    walls: wallGrid,
    ready: Promise.resolve(),
    loadProgress: () => 1,
  };
}
