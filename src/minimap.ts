import * as THREE from 'three';
import type { MapId } from './data';
import { forEachWorldTriangle, type GridBounds } from './terrain';
import type { WorldCollider } from './world';

export interface MinimapPlayerPin {
  id: string;
  name: string;
  x: number;
  z: number;
  yaw: number;
  drifting: boolean;
  speedKmh: number;
}

export interface MinimapGatePin {
  x: number;
  z: number;
}

export interface MinimapState {
  x: number;
  z: number;
  yaw: number;
  heading: number;
  mapId: MapId;
  mapCanvas: HTMLCanvasElement | null;
  bounds: GridBounds;
  speedGates: ReadonlyArray<MinimapGatePin>;
  players: ReadonlyArray<MinimapPlayerPin>;
}

export interface MinimapRouteInput {
  id: string;
  samples: ReadonlyArray<{ x: number; z: number }>;
  halfWidth: number;
  closed: boolean;
  divided?: boolean;
}

const PLAYER_COLORS = ['#5ec8ff', '#ff9f5a', '#d88cff', '#ffe066', '#ff6e91', '#67f0d4', '#a4e86f'];

function colorForPlayerId(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) {
    hash = ((hash << 5) - hash + id.charCodeAt(i)) | 0;
  }
  return PLAYER_COLORS[Math.abs(hash) % PLAYER_COLORS.length];
}

function createCanvas2D(size: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  return { canvas, ctx };
}

/**
 * World-to-baked-map projection:
 * - `+Z` maps to `-Y` (up on canvas when heading = 0)
 * - `+X` maps to `-X` (left on canvas when heading = 0, matching Three.js right-handed camera!)
 * Uses uniform scale centered inside `[0..size] × [0..size]` so rotating by `+heading` is distortion-free.
 */
export function computeSquareMapTransform(bounds: GridBounds, size: number, pad = 20): {
  toX: (wx: number) => number;
  toY: (wz: number) => number;
  pxPerMetre: number;
  centerX: number;
  centerZ: number;
  span: number;
} {
  const spanX = Math.max(10, bounds.maxX - bounds.minX);
  const spanZ = Math.max(10, bounds.maxZ - bounds.minZ);
  const span = Math.max(spanX, spanZ);
  const usable = Math.max(16, size - pad * 2);
  const pxPerMetre = usable / span;
  const centerX = 0.5 * (bounds.minX + bounds.maxX);
  const centerZ = 0.5 * (bounds.minZ + bounds.maxZ);
  const half = size * 0.5;
  return {
    toX: (wx: number) => half + (centerX - wx) * pxPerMetre,
    toY: (wz: number) => half + (centerZ - wz) * pxPerMetre,
    pxPerMetre,
    centerX,
    centerZ,
    span,
  };
}

export function bakeOpenWorldMinimap(
  routes: ReadonlyArray<MinimapRouteInput>,
  colliders: ReadonlyArray<WorldCollider>,
  bounds: GridBounds,
): HTMLCanvasElement | null {
  const surface = createCanvas2D(640);
  if (!surface) return null;
  const { canvas, ctx } = surface;
  const tf = computeSquareMapTransform(bounds, canvas.width, 24);

  // Subtle south harbor & east forest lake water accents
  ctx.fillStyle = 'rgba(58, 122, 146, 0.24)';
  ctx.beginPath();
  ctx.roundRect(
    Math.min(tf.toX(-980), tf.toX(220)),
    Math.min(tf.toY(-1220), tf.toY(-925)),
    Math.abs(tf.toX(-980) - tf.toX(220)),
    Math.abs(tf.toY(-1220) - tf.toY(-925)),
    8,
  );
  ctx.fill();

  ctx.beginPath();
  ctx.ellipse(tf.toX(980), tf.toY(-210), 210 * tf.pxPerMetre, 175 * tf.pxPerMetre, 0.2, 0, Math.PI * 2);
  ctx.fill();

  // Building footprints in Metropolis
  ctx.fillStyle = 'rgba(154, 178, 160, 0.16)';
  for (const c of colliders) {
    if (c.halfX < 4 || c.halfZ < 4) continue;
    const x0 = tf.toX(c.x + c.halfX);
    const y0 = tf.toY(c.z + c.halfZ);
    const w = c.halfX * 2 * tf.pxPerMetre;
    const h = c.halfZ * 2 * tf.pxPerMetre;
    ctx.fillRect(x0, y0, w, h);
  }

  const traceRoute = (route: MinimapRouteInput): void => {
    if (route.samples.length < 2) return;
    ctx.beginPath();
    ctx.moveTo(tf.toX(route.samples[0].x), tf.toY(route.samples[0].z));
    for (let i = 1; i < route.samples.length; i += 1) {
      ctx.lineTo(tf.toX(route.samples[i].x), tf.toY(route.samples[i].z));
    }
    if (route.closed) ctx.closePath();
  };

  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Road outer casing
  for (const route of routes) {
    traceRoute(route);
    ctx.strokeStyle = 'rgba(10, 16, 13, 0.92)';
    ctx.lineWidth = Math.max(3.6, route.halfWidth * 2 * tf.pxPerMetre + 2.4);
    ctx.stroke();
  }

  // Road surface fill (ring highway brighter mint-slate, secondary roads warm slate)
  for (const route of routes) {
    traceRoute(route);
    ctx.strokeStyle = route.divided ? '#7ca389' : '#5e7667';
    ctx.lineWidth = Math.max(2.2, route.halfWidth * 2 * tf.pxPerMetre);
    ctx.stroke();

    if (route.divided) {
      ctx.strokeStyle = 'rgba(214, 242, 222, 0.45)';
      ctx.lineWidth = 1.0;
      ctx.stroke();
    }
  }

  // Central roundabout ring & Harbor Drift Arena pad
  ctx.strokeStyle = '#7ca389';
  ctx.lineWidth = 4.2;
  ctx.beginPath();
  ctx.arc(tf.toX(-360), tf.toY(-240), 26 * tf.pxPerMetre, 0, Math.PI * 2);
  ctx.stroke();

  return canvas;
}

export function bakeAutodromMinimap(
  samples: ReadonlyArray<{ x: number; z: number }>,
  bounds: GridBounds,
  trackHalfWidth: number,
): HTMLCanvasElement | null {
  const surface = createCanvas2D(512);
  if (!surface) return null;
  const { canvas, ctx } = surface;
  const tf = computeSquareMapTransform(bounds, canvas.width, 28);

  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Pit lane loop
  ctx.beginPath();
  ctx.moveTo(tf.toX(-295), tf.toY(-275));
  ctx.lineTo(tf.toX(-225), tf.toY(-246));
  ctx.lineTo(tf.toX(175), tf.toY(-246));
  ctx.lineTo(tf.toX(245), tf.toY(-275));
  ctx.strokeStyle = 'rgba(10, 16, 13, 0.9)';
  ctx.lineWidth = Math.max(4, trackHalfWidth * 1.15 * tf.pxPerMetre + 2.5);
  ctx.stroke();
  ctx.strokeStyle = '#536c5d';
  ctx.lineWidth = Math.max(2.4, trackHalfWidth * 1.15 * tf.pxPerMetre);
  ctx.stroke();

  // Main Grand Prix circuit
  if (samples.length > 2) {
    ctx.beginPath();
    ctx.moveTo(tf.toX(samples[0].x), tf.toY(samples[0].z));
    for (let i = 1; i < samples.length; i += 2) {
      ctx.lineTo(tf.toX(samples[i].x), tf.toY(samples[i].z));
    }
    ctx.closePath();
    ctx.strokeStyle = 'rgba(8, 14, 11, 0.95)';
    ctx.lineWidth = Math.max(6.5, trackHalfWidth * 2 * tf.pxPerMetre + 3.4);
    ctx.stroke();
    ctx.strokeStyle = '#88b898';
    ctx.lineWidth = Math.max(4.2, trackHalfWidth * 2 * tf.pxPerMetre);
    ctx.stroke();
  }

  // Start / Finish marker on main straight
  ctx.strokeStyle = '#eef6ef';
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(tf.toX(0), tf.toY(-275 - trackHalfWidth * 1.25));
  ctx.lineTo(tf.toX(0), tf.toY(-275 + trackHalfWidth * 1.25));
  ctx.stroke();

  return canvas;
}

export function bakeTrackModelMinimap(
  roadMeshes: ReadonlyArray<THREE.Mesh>,
  fallbackMeshes: ReadonlyArray<THREE.Mesh>,
  bounds: GridBounds,
): HTMLCanvasElement | null {
  const surface = createCanvas2D(512);
  if (!surface) return null;
  const { canvas, ctx } = surface;
  const tf = computeSquareMapTransform(bounds, canvas.width, 26);

  const sources = roadMeshes.length > 0 ? roadMeshes : fallbackMeshes;
  const edge1 = new THREE.Vector3();
  const edge2 = new THREE.Vector3();
  const normal = new THREE.Vector3();

  // Pass 1: subtle dark track casing, Pass 2: crisp road fill
  for (const pass of [0, 1] as const) {
    ctx.fillStyle = pass === 0 ? 'rgba(8, 14, 11, 0.9)' : '#82b091';
    ctx.strokeStyle = pass === 0 ? 'rgba(8, 14, 11, 0.9)' : '#82b091';
    ctx.lineWidth = pass === 0 ? 3.2 : 0.9;
    ctx.lineJoin = 'round';

    for (const mesh of sources) {
      forEachWorldTriangle(mesh, (a, b, c) => {
        normal.crossVectors(edge1.subVectors(b, a), edge2.subVectors(c, a));
        const len = normal.length();
        if (len <= 0 || Math.abs(normal.y) / len < 0.55) return;
        const x1 = tf.toX(a.x);
        const y1 = tf.toY(a.z);
        const x2 = tf.toX(b.x);
        const y2 = tf.toY(b.z);
        const x3 = tf.toX(c.x);
        const y3 = tf.toY(c.z);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.lineTo(x3, y3);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      });
    }
  }

  return canvas;
}

export class MinimapView {
  private mode: 'radar' | 'overview' = 'radar';
  private readonly ctx: CanvasRenderingContext2D | null;
  private pixelSize = 0;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly modeBadge: HTMLElement,
    private readonly playerBadge: HTMLElement,
  ) {
    this.ctx = canvas.getContext('2d');
  }

  toggleMode(): 'radar' | 'overview' {
    this.mode = this.mode === 'radar' ? 'overview' : 'radar';
    this.modeBadge.textContent = this.mode === 'radar' ? 'YAKIN' : 'TÜM HARİTA';
    return this.mode;
  }

  render(state: MinimapState, onlineConnected: boolean, totalOnlineCount: number): void {
    const ctx = this.ctx;
    if (!ctx) return;

    const cssSize = Math.max(110, this.canvas.clientWidth || 180);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetPx = Math.round(cssSize * dpr);
    if (this.pixelSize !== targetPx) {
      this.pixelSize = targetPx;
      this.canvas.width = targetPx;
      this.canvas.height = targetPx;
    }

    const totalShown = onlineConnected ? Math.max(totalOnlineCount, state.players.length + 1) : state.players.length + 1;
    this.playerBadge.textContent = totalShown > 1 ? totalShown + ' OYUNCU' : '1 SÜRÜCÜ';
    this.playerBadge.classList.toggle('is-multi', totalShown > 1 || onlineConnected);

    const w = this.canvas.width;
    const h = this.canvas.height;
    const cx = w * 0.5;
    const cy = h * 0.5;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // Subtle dark topographic radar background + range rings
    const bgGrad = ctx.createRadialGradient(cx, cy, w * 0.06, cx, cy, w * 0.68);
    bgGrad.addColorStop(0, '#1c2822');
    bgGrad.addColorStop(1, '#111915');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(184, 237, 201, 0.07)';
    ctx.lineWidth = 1 * dpr;
    for (const rShare of [0.26, 0.46]) {
      ctx.beginPath();
      ctx.arc(cx, cy, w * rShare, 0, Math.PI * 2);
      ctx.stroke();
    }

    const { bounds, mapCanvas } = state;
    const overview = this.mode === 'overview';
    const heading = overview ? 0 : state.heading;
    const radarRangeM = state.mapId === 'city-highway' ? 370 : 250;

    if (mapCanvas) {
      const tf = computeSquareMapTransform(bounds, mapCanvas.width, state.mapId === 'city-highway' ? 24 : 26);
      ctx.save();
      if (overview) {
        const pad = 8 * dpr;
        const drawSize = w - pad * 2;
        ctx.drawImage(mapCanvas, pad, pad, drawSize, drawSize);
      } else {
        const pxScale = (w * 0.5) / (radarRangeM * tf.pxPerMetre);
        const playerMapX = tf.toX(state.x);
        const playerMapY = tf.toY(state.z);
        ctx.translate(cx, cy);
        ctx.rotate(heading);
        ctx.scale(pxScale, pxScale);
        ctx.drawImage(mapCanvas, -playerMapX, -playerMapY);
      }
      ctx.restore();
    }

    // World -> Minimap screen coordinates helper
    const overviewTf = overview ? computeSquareMapTransform(bounds, w, 14 * dpr) : null;
    const radarScale = (w * 0.5) / radarRangeM;
    const cosH = Math.cos(heading);
    const sinH = Math.sin(heading);

    const projectWorld = (wx: number, wz: number): { sx: number; sy: number } => {
      if (overviewTf) {
        return { sx: overviewTf.toX(wx), sy: overviewTf.toY(wz) };
      }
      const dx = wx - state.x;
      const dz = wz - state.z;
      const uRight = -dx * cosH + dz * sinH;
      const uFwd = dx * sinH + dz * cosH;
      return {
        sx: cx + uRight * radarScale,
        sy: cy - uFwd * radarScale,
      };
    };

    // Forward view cone in radar mode
    if (!overview) {
      const coneGrad = ctx.createRadialGradient(cx, cy, 2 * dpr, cx, cy, w * 0.42);
      coneGrad.addColorStop(0, 'rgba(184, 237, 201, 0.20)');
      coneGrad.addColorStop(1, 'rgba(184, 237, 201, 0)');
      ctx.fillStyle = coneGrad;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, w * 0.42, -Math.PI * 0.5 - 0.42, -Math.PI * 0.5 + 0.42);
      ctx.closePath();
      ctx.fill();
    }

    // Speed Gates
    for (const gate of state.speedGates) {
      const { sx, sy } = projectWorld(gate.x, gate.z);
      if (sx < -8 || sx > w + 8 || sy < -8 || sy > h + 8) continue;
      ctx.fillStyle = '#f4c567';
      ctx.strokeStyle = '#101814';
      ctx.lineWidth = 1.4 * dpr;
      ctx.beginPath();
      ctx.arc(sx, sy, 3.2 * dpr, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // Remote Multiplayer Players (in-bounds chevron + out-of-range edge pointer so friends are ALWAYS visible!)
    const margin = 13 * dpr;
    for (const player of state.players) {
      const color = colorForPlayerId(player.id);
      const raw = projectWorld(player.x, player.z);
      const offX = raw.sx - cx;
      const offY = raw.sy - cy;
      const maxBox = cx - margin;
      const clampedScale = Math.max(Math.abs(offX), Math.abs(offY)) > maxBox
        ? maxBox / Math.max(Math.abs(offX), Math.abs(offY), 1e-3)
        : 1;
      const isClamped = !overview && clampedScale < 1;
      const px = isClamped ? cx + offX * clampedScale : raw.sx;
      const py = isClamped ? cy + offY * clampedScale : raw.sy;

      if (player.drifting && !isClamped) {
        ctx.strokeStyle = color;
        ctx.globalAlpha = 0.45;
        ctx.lineWidth = 1.6 * dpr;
        ctx.beginPath();
        ctx.arc(px, py, 8.5 * dpr, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      const arrowRot = isClamped
        ? Math.atan2(offX, -offY)
        : heading - player.yaw;
      drawPlayerChevron(ctx, px, py, arrowRot, (isClamped ? 5.2 : 6.4) * dpr, color, '#0d1511', dpr);

      // Crisp player name tag
      const label = (player.name || 'Sürücü').slice(0, 12);
      ctx.font = `600 ${Math.round(8.5 * dpr)}px "Manrope", sans-serif`;
      const tw = ctx.measureText(label).width;
      const padX = 4 * dpr;
      const boxW = tw + padX * 2;
      const boxH = 12 * dpr;
      const lx = Math.max(3 * dpr, Math.min(w - boxW - 3 * dpr, px - boxW * 0.5));
      const ly = py > h - 24 * dpr ? py - 9 * dpr - boxH : py + 8 * dpr;
      ctx.fillStyle = 'rgba(11, 18, 14, 0.86)';
      ctx.strokeStyle = color;
      ctx.lineWidth = 0.9 * dpr;
      ctx.beginPath();
      ctx.roundRect(lx, ly, boxW, boxH, 3.5 * dpr);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#eff6f0';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, lx + boxW * 0.5, ly + boxH * 0.54);
    }

    // Local Player Chevron
    const selfPos = overview ? projectWorld(state.x, state.z) : { sx: cx, sy: cy };
    const selfRot = overview ? -state.yaw : heading - state.yaw;
    ctx.save();
    ctx.shadowColor = 'rgba(117, 214, 155, 0.65)';
    ctx.shadowBlur = 8 * dpr;
    drawPlayerChevron(ctx, selfPos.sx, selfPos.sy, selfRot, 7.4 * dpr, '#b8edc9', '#0e1913', dpr);
    ctx.restore();

    // North (`K`) compass badge along top/rotated edge
    const northAngle = heading - Math.PI * 0.5;
    const compassR = w * 0.5 - 10 * dpr;
    const nx = cx + Math.cos(northAngle) * compassR;
    const ny = cy + Math.sin(northAngle) * compassR;
    ctx.fillStyle = 'rgba(14, 22, 18, 0.88)';
    ctx.strokeStyle = 'rgba(184, 237, 201, 0.36)';
    ctx.lineWidth = 1 * dpr;
    ctx.beginPath();
    ctx.arc(nx, ny, 7.2 * dpr, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#b8edc9';
    ctx.font = `700 ${Math.round(7.5 * dpr)}px "Space Grotesk", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('K', nx, ny + 0.5 * dpr);
  }
}

function drawPlayerChevron(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rot: number,
  size: number,
  fill: string,
  stroke: string,
  dpr: number,
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rot);
  ctx.beginPath();
  ctx.moveTo(0, -size * 1.15);
  ctx.lineTo(size * 0.82, size * 0.92);
  ctx.lineTo(0, size * 0.46);
  ctx.lineTo(-size * 0.82, size * 0.92);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 1.6 * dpr;
  ctx.lineJoin = 'round';
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}
