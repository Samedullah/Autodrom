import * as THREE from 'three';
import type { SkyColors } from './atmosphere';
import type { GameSettings } from './save';

// Time of day and weather: where the sun (or moon) is, the sky's colours, how
// strong each light is, fog, rain, snow, gradual snow cover, automatic weather
// events, and how wet the ground is. It only computes and draws the weather;
// the engine applies the numbers to its lights. Nothing here touches driving physics.

export type WeatherKind = 'clear' | 'drizzle' | 'storm' | 'light-snow' | 'heavy-snow';

export interface EnvironmentState {
  /** Hours, 0..24. */
  timeOfDay: number;
  /** Whether the clock runs. */
  cycleRunning: boolean;
  /** Real minutes per in-game day. */
  cycleMinutes: number;
  /** Whether weather evolves automatically while playing. */
  autoWeather: boolean;
  /** 0 dry .. 1 downpour. */
  rain: number;
  /** 0 clear .. 1 heavy snowfall. */
  snow: number;
  /** 0 bare ground .. 1 full snow blanket (grows as snow falls, melts when clear/rainy). */
  snowAccumulation: number;
  /** Lightning strikes now and then in heavy rain. */
  lightning: boolean;
  /** Raindrops landing on the camera lens. */
  lensDrops: boolean;
}

export interface EnvironmentLighting {
  sky: SkyColors;
  /** Direction towards the light that casts shadows (sun by day, moon at night). */
  lightDirection: THREE.Vector3;
  lightColor: THREE.Color;
  /** Share of the quality level's full sun strength. */
  lightShare: number;
  fillSky: THREE.Color;
  fillGround: THREE.Color;
  /** Share of the quality level's fill (hemisphere) strength. */
  fillShare: number;
  /** Bake brightness of the sun/moon disc and its halo. */
  disc: number;
  glow: number;
  /** Multipliers for the fog's near and far distances. */
  fogNear: number;
  fogFar: number;
  /** 0 day .. 1 night: headlights. */
  darkness: number;
  /** 0 dry .. 1 soaked: lags behind the rain. */
  wetness: number;
  /** 0 bare .. 1 full snow accumulation on upward surfaces. */
  snowCover: number;
  /** 0..1 lightning flash right now. */
  flash: number;
  /** True on the exact frame a new lightning bolt struck (for thunder audio). */
  struck: boolean;
}

interface SkyKey { hour: number; zenith: string; horizon: string; ground: string; light: string }

// Clear-sky colours through the day; values between keys are blended.
const SKY_KEYS: SkyKey[] = [
  { hour: 0, zenith: '#060b16', horizon: '#1a2232', ground: '#0c100d', light: '#9fb4ff' },
  { hour: 4.9, zenith: '#0a1222', horizon: '#26304a', ground: '#0e120e', light: '#9fb4ff' },
  { hour: 6.1, zenith: '#2f4a78', horizon: '#e5a27a', ground: '#3a3a30', light: '#ffb070' },
  { hour: 8, zenith: '#4f81bd', horizon: '#d6cfc0', ground: '#535a4a', light: '#ffe2bd' },
  { hour: 12, zenith: '#5d8fc9', horizon: '#c9d6d6', ground: '#5d6655', light: '#fff2da' },
  { hour: 16.5, zenith: '#5486c2', horizon: '#d8d2c2', ground: '#596050', light: '#ffe6c4' },
  { hour: 17.9, zenith: '#33507f', horizon: '#ee9c68', ground: '#3d3a2e', light: '#ff9850' },
  { hour: 19.3, zenith: '#0c1528', horizon: '#2a3148', ground: '#0e110e', light: '#9fb4ff' },
  { hour: 24, zenith: '#060b16', horizon: '#1a2232', ground: '#0c100d', light: '#9fb4ff' },
];

// Overcast tones the sky blends to under rain vs wintry snowfall.
const OVERCAST_DAY = { zenith: new THREE.Color('#6d7780'), horizon: new THREE.Color('#9ba3a7'), ground: new THREE.Color('#4b5048') };
const OVERCAST_NIGHT = { zenith: new THREE.Color('#0c0f14'), horizon: new THREE.Color('#1d2228'), ground: new THREE.Color('#0b0d0c') };
const SNOW_SKY_DAY = { zenith: new THREE.Color('#7f8d9c'), horizon: new THREE.Color('#cfd8e2'), ground: new THREE.Color('#808a94') };
const SNOW_SKY_NIGHT = { zenith: new THREE.Color('#111824'), horizon: new THREE.Color('#283344'), ground: new THREE.Color('#18202b') };
const SNOW_GROUND_DAY = new THREE.Color('#9ea9b5');
const SNOW_GROUND_NIGHT = new THREE.Color('#1e2736');

const SUN_MAX_ELEVATION = THREE.MathUtils.degToRad(58);
// Shadows from a sun right at the horizon would stretch across the whole map.
const MIN_SHADOW_ELEVATION = 0.18;
const MOON_STRENGTH = 0.05;      // moonlight as a share of full sun
// Lightning: only in heavy storms, spaced out so thunder rolls finish naturally with rain between strikes.
const LIGHTNING_MIN_RAIN = 0.55;
const LIGHTNING_GAP = [18, 48] as const;
const FLASH_COLOR = new THREE.Color('#d6e0ff');
/** Seconds for one flicker of a flash to fade to ~37%. */
const FLASH_DECAY = 0.11;
const WET_UP_SECONDS = 25;       // to soak the ground under steady rain
const DRY_SECONDS = 70;          // to dry again
const SNOW_ACCUM_SECONDS = 56;   // to build a thick snow layer under heavy snowfall
const SNOW_MELT_SECONDS = 115;   // to melt away gradually once snow stops

const WEATHER_ORDER: readonly WeatherKind[] = ['clear', 'drizzle', 'storm', 'light-snow', 'heavy-snow'];

const WEATHER_LABELS: Record<WeatherKind, string> = {
  clear: 'Açık',
  drizzle: 'Hafif Yağmur',
  storm: 'Fırtına',
  'light-snow': 'Kar Yağışı',
  'heavy-snow': 'Yoğun Kar',
};

const color = (hex: string): THREE.Color => new THREE.Color(hex);
const KEY_COLORS = SKY_KEYS.map((key) => ({
  hour: key.hour, zenith: color(key.zenith), horizon: color(key.horizon), ground: color(key.ground), light: color(key.light),
}));

function sunDirectionAt(hour: number, into: THREE.Vector3): number {
  // The sun rises at 6, peaks at 12, sets at 18; it crosses the sky from east to west.
  const angle = ((hour - 6) / 12) * Math.PI;
  const elevation = Math.asin(Math.sin(angle) * Math.sin(SUN_MAX_ELEVATION));
  const azimuth = THREE.MathUtils.degToRad(100 + 160 * ((hour - 6) / 12));
  into.set(Math.cos(elevation) * Math.sin(azimuth), Math.sin(elevation), Math.cos(elevation) * Math.cos(azimuth));
  return Math.sin(elevation);
}

export class Environment {
  readonly state: EnvironmentState = {
    timeOfDay: 13,
    cycleRunning: true,
    cycleMinutes: 24,
    autoWeather: true,
    rain: 0,
    snow: 0,
    snowAccumulation: 0,
    lightning: true,
    lensDrops: true,
  };
  readonly rain: RainField;
  readonly snow: SnowField;
  readonly bolt: LightningBolt;
  /** Seconds until the next automatic strike. */
  private nextStrike = 0;
  /** Seconds since the last strike, and its flicker: start time and strength of each pulse. */
  private strikeAge = Infinity;
  private pendingThunder = false;
  private readonly pulses: Array<[number, number]> = [];
  private flash = 0;
  private wetness = 0;

  // Automatic dynamic weather director state.
  private weatherKind: WeatherKind = 'clear';
  private weatherTimer = 42 + Math.random() * 28;
  private targetRain = 0;
  private targetSnow = 0;

  private readonly lighting: EnvironmentLighting = {
    sky: { zenith: new THREE.Color(), horizon: new THREE.Color(), ground: new THREE.Color(), sun: new THREE.Color() },
    lightDirection: new THREE.Vector3(0, 1, 0),
    lightColor: new THREE.Color(),
    lightShare: 1,
    fillSky: new THREE.Color(),
    fillGround: new THREE.Color(),
    fillShare: 1,
    disc: 40,
    glow: 1,
    fogNear: 1,
    fogFar: 1,
    darkness: 0,
    wetness: 0,
    snowCover: 0,
    flash: 0,
    struck: false,
  };
  private readonly sun = new THREE.Vector3();
  private readonly moon = new THREE.Vector3();
  private readonly overcast = { zenith: new THREE.Color(), horizon: new THREE.Color(), ground: new THREE.Color() };
  private readonly snowSky = { zenith: new THREE.Color(), horizon: new THREE.Color(), ground: new THREE.Color() };
  private readonly snowGroundBounce = new THREE.Color();

  constructor(quality: GameSettings['quality']) {
    this.rain = new RainField(quality);
    this.snow = new SnowField(quality);
    this.bolt = new LightningBolt();
  }

  /** Human-readable Turkish description of the current weather. */
  get currentWeatherLabel(): string {
    const { rain, snow } = this.state;
    if (snow >= 0.6) return 'Yoğun Kar';
    if (snow >= 0.08) return 'Kar Yağışı';
    if (rain >= 0.58) return 'Fırtına';
    if (rain >= 0.08) return 'Yağmurlu';
    if (this.state.autoWeather && this.weatherKind !== 'clear') {
      return WEATHER_LABELS[this.weatherKind] + ' (Geçiş)';
    }
    return 'Açık';
  }

  /** Jumps to the next dynamic weather event so the player/dev can preview transitions. */
  advanceWeather(specific?: WeatherKind): void {
    const next = specific ?? this.pickNextWeather();
    this.applyWeatherTarget(next);
    if (!specific) {
      this.state.autoWeather = true;
    }
  }

  private pickNextWeather(): WeatherKind {
    // Weighted variety: clear breaks between rain, storm, light snow, and heavy snow.
    const candidates: Array<[WeatherKind, number]> = this.weatherKind === 'clear'
      ? [
          ['drizzle', 0.24],
          ['storm', 0.20],
          ['light-snow', 0.30],
          ['heavy-snow', 0.26],
        ]
      : (this.weatherKind === 'light-snow' || this.weatherKind === 'heavy-snow')
        ? [
            ['clear', 0.48],
            [this.weatherKind === 'light-snow' ? 'heavy-snow' : 'light-snow', 0.30],
            ['drizzle', 0.22],
          ]
        : [
            ['clear', 0.46],
            [this.weatherKind === 'drizzle' ? 'storm' : 'drizzle', 0.26],
            ['light-snow', 0.28],
          ];

    let roll = Math.random();
    for (const [kind, weight] of candidates) {
      roll -= weight;
      if (roll <= 0) return kind;
    }
    const idx = (WEATHER_ORDER.indexOf(this.weatherKind) + 1) % WEATHER_ORDER.length;
    return WEATHER_ORDER[idx];
  }

  private applyWeatherTarget(kind: WeatherKind): void {
    this.weatherKind = kind;
    switch (kind) {
      case 'clear':
        this.targetRain = 0;
        this.targetSnow = 0;
        this.weatherTimer = 55 + Math.random() * 45;
        break;
      case 'drizzle':
        this.targetRain = 0.24 + Math.random() * 0.22;
        this.targetSnow = 0;
        this.weatherTimer = 42 + Math.random() * 32;
        break;
      case 'storm':
        this.targetRain = 0.68 + Math.random() * 0.28;
        this.targetSnow = 0;
        this.weatherTimer = 38 + Math.random() * 28;
        break;
      case 'light-snow':
        this.targetRain = 0;
        this.targetSnow = 0.32 + Math.random() * 0.22;
        this.weatherTimer = 52 + Math.random() * 34;
        break;
      case 'heavy-snow':
        this.targetRain = 0;
        this.targetSnow = 0.74 + Math.random() * 0.24;
        this.weatherTimer = 48 + Math.random() * 32;
        break;
    }
  }

  /** A lightning strike now: a few quick flickers of light and a bolt in the sky. */
  strike(): void {
    this.strikeAge = 0;
    this.pendingThunder = true;
    this.pulses.length = 0;
    const count = 2 + Math.floor(Math.random() * 3);
    let start = 0;
    for (let i = 0; i < count; i += 1) {
      this.pulses.push([start, i === 0 ? 0.7 + Math.random() * 0.3 : 0.35 + Math.random() * 0.65]);
      start += 0.07 + Math.random() * 0.16;
    }
    this.bolt.build((Math.random() - 0.5) * 2.2);
  }

  set(changes: Partial<EnvironmentState>): void {
    const wasAuto = this.state.autoWeather;
    Object.assign(this.state, changes);
    this.state.timeOfDay = THREE.MathUtils.euclideanModulo(this.state.timeOfDay, 24);
    this.state.rain = THREE.MathUtils.clamp(this.state.rain, 0, 1);
    this.state.snow = THREE.MathUtils.clamp(this.state.snow, 0, 1);
    this.state.snowAccumulation = THREE.MathUtils.clamp(this.state.snowAccumulation, 0, 1);
    this.state.cycleMinutes = Math.max(1, this.state.cycleMinutes);
    if (!wasAuto && this.state.autoWeather) {
      this.targetRain = this.state.rain;
      this.targetSnow = this.state.snow;
      this.weatherTimer = 28 + Math.random() * 24;
    }
  }

  get currentWetness(): number {
    return this.wetness;
  }

  get currentSnowCover(): number {
    return this.state.snowAccumulation;
  }

  /** Advances the clock, automatic weather, snow accumulation and wetness; returns lighting. */
  update(dt: number): EnvironmentLighting {
    const state = this.state;
    if (state.cycleRunning) state.timeOfDay = (state.timeOfDay + dt * 24 / (state.cycleMinutes * 60)) % 24;

    // Automatic dynamic weather transitions while playing.
    if (state.autoWeather) {
      this.weatherTimer -= dt;
      if (this.weatherTimer <= 0) {
        this.applyWeatherTarget(this.pickNextWeather());
      }
      // Smoothly cross-transition so rain subsides before snow starts (and vice versa).
      const effectiveTargetRain = state.snow > 0.06 && this.targetRain > 0 ? 0 : this.targetRain;
      const effectiveTargetSnow = state.rain > 0.06 && this.targetSnow > 0 ? 0 : this.targetSnow;
      const slew = dt / 18;
      state.rain += THREE.MathUtils.clamp(effectiveTargetRain - state.rain, -slew, slew);
      state.snow += THREE.MathUtils.clamp(effectiveTargetSnow - state.snow, -slew, slew);
    }

    // Gradual snow accumulation when snowing, and natural melting when snow stops.
    if (state.snow > 0.015) {
      const maxCover = Math.min(1, 0.34 + state.snow * 0.78);
      if (state.snowAccumulation < maxCover) {
        const buildRate = (0.20 + 0.80 * state.snow) / SNOW_ACCUM_SECONDS;
        state.snowAccumulation = Math.min(maxCover, state.snowAccumulation + buildRate * dt);
      }
    } else if (state.snowAccumulation > 0) {
      const meltRate = (1 + state.rain * 1.9) / SNOW_MELT_SECONDS;
      state.snowAccumulation = Math.max(0, state.snowAccumulation - meltRate * dt);
    }

    // Wetness from rain (plus slight road dampness while snow melts).
    const meltDamp = state.snow <= 0.02 && state.snowAccumulation > 0.03 ? 0.26 : 0;
    const wetTarget = Math.max(state.rain, meltDamp);
    const wetRate = wetTarget > this.wetness ? 1 / WET_UP_SECONDS : 1 / DRY_SECONDS;
    this.wetness += THREE.MathUtils.clamp(wetTarget - this.wetness, -wetRate * dt, wetRate * dt);

    if (state.lightning && state.rain >= LIGHTNING_MIN_RAIN) {
      this.nextStrike -= dt;
      if (this.nextStrike <= 0) {
        this.strike();
        const heavy = THREE.MathUtils.smoothstep(state.rain, LIGHTNING_MIN_RAIN, 1);
        this.nextStrike = THREE.MathUtils.lerp(LIGHTNING_GAP[1], LIGHTNING_GAP[0], heavy) * (0.75 + Math.random() * 0.65);
      }
    } else {
      this.nextStrike = 10 + Math.random() * 14;
    }
    this.strikeAge += dt;
    // Each pulse lights up at once and dies away in a few hundredths of a second.
    this.flash = 0;
    for (const [start, strength] of this.pulses) {
      const t = this.strikeAge - start;
      if (t >= 0) this.flash = Math.max(this.flash, strength * Math.exp(-t / FLASH_DECAY));
    }
    if (this.flash < 0.003 && this.strikeAge > 1) this.pulses.length = 0;
    return this.evaluate();
  }

  private evaluate(): EnvironmentLighting {
    const { timeOfDay: hour, rain, snow, snowAccumulation: snowCover } = this.state;
    const out = this.lighting;
    let i = 0;
    while (i < KEY_COLORS.length - 2 && KEY_COLORS[i + 1].hour <= hour) i += 1;
    const a = KEY_COLORS[i];
    const b = KEY_COLORS[i + 1];
    const t = THREE.MathUtils.smoothstep(hour, a.hour, b.hour);
    out.sky.zenith.lerpColors(a.zenith, b.zenith, t);
    out.sky.horizon.lerpColors(a.horizon, b.horizon, t);
    out.sky.ground.lerpColors(a.ground, b.ground, t);
    out.lightColor.lerpColors(a.light, b.light, t);

    const sunHeight = sunDirectionAt(hour, this.sun);
    const moonHeight = sunDirectionAt((hour + 12) % 24, this.moon);
    const day = THREE.MathUtils.smoothstep(sunHeight, -0.04, 0.16);
    out.darkness = 1 - THREE.MathUtils.smoothstep(sunHeight, -0.06, 0.08);

    // Rain clouds vs crisp silver winter clouds under snowfall.
    this.overcast.zenith.lerpColors(OVERCAST_NIGHT.zenith, OVERCAST_DAY.zenith, day);
    this.overcast.horizon.lerpColors(OVERCAST_NIGHT.horizon, OVERCAST_DAY.horizon, day);
    this.overcast.ground.lerpColors(OVERCAST_NIGHT.ground, OVERCAST_DAY.ground, day);
    const rainCloud = rain * 0.85;
    out.sky.zenith.lerp(this.overcast.zenith, rainCloud);
    out.sky.horizon.lerp(this.overcast.horizon, rainCloud);
    out.sky.ground.lerp(this.overcast.ground, rainCloud);

    if (snow > 0.001) {
      this.snowSky.zenith.lerpColors(SNOW_SKY_NIGHT.zenith, SNOW_SKY_DAY.zenith, day);
      this.snowSky.horizon.lerpColors(SNOW_SKY_NIGHT.horizon, SNOW_SKY_DAY.horizon, day);
      this.snowSky.ground.lerpColors(SNOW_SKY_NIGHT.ground, SNOW_SKY_DAY.ground, day);
      const snowCloud = snow * 0.82;
      out.sky.zenith.lerp(this.snowSky.zenith, snowCloud);
      out.sky.horizon.lerp(this.snowSky.horizon, snowCloud);
      out.sky.ground.lerp(this.snowSky.ground, snowCloud);
    }

    if (snowCover > 0.005) {
      this.snowGroundBounce.lerpColors(SNOW_GROUND_NIGHT, SNOW_GROUND_DAY, day);
      out.sky.ground.lerp(this.snowGroundBounce, snowCover * 0.72);
    }

    const precip = Math.min(1, rain + snow * 0.88);
    const useSun = sunHeight >= 0 || moonHeight < 0;
    out.lightDirection.copy(useSun ? this.sun : this.moon);
    if (out.lightDirection.y < MIN_SHADOW_ELEVATION) {
      out.lightDirection.y = MIN_SHADOW_ELEVATION;
      out.lightDirection.normalize();
    }
    const moonlight = MOON_STRENGTH * THREE.MathUtils.smoothstep(moonHeight, 0, 0.25);
    out.lightShare = (useSun ? day : moonlight) * (1 - 0.7 * rain - 0.52 * snow);
    out.sky.sun.copy(out.lightColor);
    out.disc = useSun ? 40 * day : 4 * moonlight / MOON_STRENGTH;
    out.glow = (useSun ? 1 : 0.3) * Math.max(0, 1 - precip);

    out.fillSky.lerpColors(out.sky.horizon, out.sky.zenith, 0.5);
    out.fillGround.copy(out.sky.ground);
    out.fillShare = THREE.MathUtils.lerp(0.22, 1, day) * (1 + 0.6 * rain + 0.72 * snow + 0.22 * snowCover);
    out.fogNear = Math.max(0.24, 1 - 0.6 * rain - 0.64 * snow);
    out.fogFar = Math.max(0.30, 1 - 0.5 * rain - 0.56 * snow);
    out.darkness = Math.max(out.darkness, rain * 0.55, snow * 0.32);
    out.wetness = this.wetness;
    out.snowCover = snowCover;

    // Lightning: the clouds light up blue-white and fill every shadow for an instant.
    const flash = this.flash;
    out.flash = flash;
    out.struck = this.pendingThunder;
    this.pendingThunder = false;
    if (flash > 0) {
      // The sky stays darker than the bolt so the bolt still reads against it.
      out.sky.zenith.lerp(FLASH_COLOR, flash * 0.3);
      out.sky.horizon.lerp(FLASH_COLOR, flash * 0.42);
      out.fillSky.lerp(FLASH_COLOR, flash);
      out.fillShare += flash * 4;
    }
    return out;
  }

  dispose(): void {
    this.rain.dispose();
    this.snow.dispose();
    this.bolt.dispose();
  }
}

const BOLT_DISTANCE = 850;
const BOLT_TOP = 420;
/** Sideways spacing of the bolt's three strands (about a pixel apart at BOLT_DISTANCE). */
const BOLT_WIDTH = 1.1;

/**
 * A lightning bolt far off in the sky: a jagged line from the clouds to the
 * ground with a few forks, rebuilt for every strike and shown only during
 * its flash. It follows the camera like the sky does.
 */
export class LightningBolt {
  readonly mesh: THREE.LineSegments;
  private readonly material = new THREE.LineBasicMaterial({ color: '#eef2ff', transparent: true, fog: false, toneMapped: false, depthWrite: false });
  private readonly direction = new THREE.Vector3(0, 0, 1);
  /** Bolt's angle from where the camera looks, so the player sees most strikes. */
  private angle = 0;

  constructor() {
    this.mesh = new THREE.LineSegments(new THREE.BufferGeometry(), this.material);
    this.mesh.name = 'lightning';
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.userData.castsShadow = false;
  }

  /** A new bolt, `angle` radians to the side of the camera's view. */
  build(angle: number): void {
    this.angle = angle;
    const points: number[] = [];
    // Built facing +Z; update() turns it to its place around the camera.
    const forward = new THREE.Vector3(0, 0, 1);
    const side = new THREE.Vector3(1, 0, 0);
    // Walks down from the cloud base in short kinks; forks branch off sideways and die out.
    const walk = (start: THREE.Vector3, drop: number, spread: number, steps: number, fork: number): void => {
      const at = start.clone();
      for (let i = 0; i < steps; i += 1) {
        const next = at.clone()
          .addScaledVector(side, (Math.random() - 0.5) * spread)
          .addScaledVector(forward, (Math.random() - 0.5) * spread * 0.6);
        next.y -= drop * (0.6 + Math.random() * 0.8);
        points.push(at.x, at.y, at.z, next.x, next.y, next.z);
        at.copy(next);
        if (fork > 0 && Math.random() < 0.18) walk(at, drop * 0.8, spread * 1.3, 3 + Math.floor(Math.random() * 5), fork - 1);
      }
    };
    walk(new THREE.Vector3((Math.random() - 0.5) * 120, BOLT_TOP, 0), BOLT_TOP / 26, 34, 26, 2);
    // A 1-pixel line is lost at this distance: draw it three times side by side.
    const thick: number[] = [];
    for (const offset of [-BOLT_WIDTH, 0, BOLT_WIDTH]) {
      for (let i = 0; i < points.length; i += 3) thick.push(points[i] + offset, points[i + 1], points[i + 2]);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(thick, 3));
    this.mesh.geometry.dispose();
    this.mesh.geometry = geometry;
  }

  update(camera: THREE.Camera, flash: number): void {
    const visible = flash > 0.12;
    this.mesh.visible = visible;
    if (!visible) return;
    // Out in front of the camera at the bolt's angle, standing on the horizon below it.
    camera.getWorldDirection(this.direction);
    const yaw = Math.atan2(this.direction.x, this.direction.z) + this.angle;
    this.direction.set(Math.sin(yaw), 0, Math.cos(yaw));
    this.mesh.rotation.y = yaw;
    this.mesh.position.copy(camera.position).addScaledVector(this.direction, BOLT_DISTANCE);
    this.mesh.position.y = camera.position.y - 60;
    this.material.opacity = Math.min(1, flash * 1.4);
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}

/**
 * Rain streaks in a box that travels with the camera. Every streak moves in
 * the vertex shader from a time uniform, so falling rain costs no CPU work;
 * the intensity sets how many streaks are drawn.
 */
export class RainField {
  readonly mesh: THREE.LineSegments;
  private readonly material: THREE.ShaderMaterial;
  private readonly capacity: number;

  constructor(quality: GameSettings['quality']) {
    this.capacity = quality === 'ultra' ? 9000 : quality === 'high' ? 6000 : quality === 'medium' ? 3500 : 1600;
    const base = new Float32Array(this.capacity * 2 * 3);
    const end = new Float32Array(this.capacity * 2);
    for (let i = 0; i < this.capacity; i += 1) {
      const x = Math.random();
      const y = Math.random();
      const z = Math.random();
      for (let v = 0; v < 2; v += 1) {
        base.set([x, y, z], (i * 2 + v) * 3);
        end[i * 2 + v] = v;
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(base, 3));
    geometry.setAttribute('aEnd', new THREE.BufferAttribute(end, 1));
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uCamera: { value: new THREE.Vector3() },
        uTime: { value: 0 },
        uBox: { value: new THREE.Vector3(46, 26, 46) },
        uFall: { value: 15 },
        uWind: { value: new THREE.Vector2(1.6, 0.7) },
        uLength: { value: 0.85 },
        uOpacity: { value: 0 },
        uColor: { value: new THREE.Color(0.72, 0.77, 0.82) },
      },
      vertexShader: /* glsl */ `
        attribute float aEnd;
        uniform vec3 uCamera;
        uniform float uTime;
        uniform vec3 uBox;
        uniform float uFall;
        uniform vec2 uWind;
        uniform float uLength;
        varying float vEnd;
        void main() {
          vec3 p = position * uBox;
          vec3 velocity = vec3(uWind.x, -uFall, uWind.y);
          // Fall and drift, wrapped inside a box centred on the camera.
          vec3 moved = p + velocity * uTime;
          vec3 world;
          world.y = uCamera.y - uBox.y * 0.35 + mod(moved.y, uBox.y);
          world.xz = uCamera.xz + mod(moved.xz - uCamera.xz, uBox.xz) - uBox.xz * 0.5;
          world -= normalize(velocity) * uLength * aEnd;
          vEnd = aEnd;
          gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uOpacity;
        uniform vec3 uColor;
        varying float vEnd;
        void main() {
          gl_FragColor = vec4(uColor, uOpacity * mix(1.0, 0.15, vEnd));
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthWrite: false,
      fog: false,
    });
    this.mesh = new THREE.LineSegments(geometry, this.material);
    this.mesh.name = 'rain';
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.userData.castsShadow = false;
  }

  update(camera: THREE.Camera, time: number, intensity: number, brightness: number): void {
    const visible = intensity > 0.01;
    this.mesh.visible = visible;
    if (!visible) return;
    const u = this.material.uniforms;
    (u.uCamera.value as THREE.Vector3).copy(camera.position);
    u.uTime.value = time % 1000;
    u.uOpacity.value = 0.18 + 0.32 * intensity;
    (u.uColor.value as THREE.Color).setRGB(0.72, 0.77, 0.82).multiplyScalar(0.35 + 0.65 * brightness);
    this.mesh.geometry.setDrawRange(0, Math.ceil(this.capacity * intensity) * 2);
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}

/**
 * Soft drifting snowflakes in a camera-centred box, animated purely on the GPU.
 * Each flake falls at its own speed and flutters gently in 3D wind swirls.
 */
export class SnowField {
  readonly mesh: THREE.Points;
  private readonly material: THREE.ShaderMaterial;
  private readonly capacity: number;

  constructor(quality: GameSettings['quality']) {
    this.capacity = quality === 'ultra' ? 10000 : quality === 'high' ? 7000 : quality === 'medium' ? 4200 : 2000;
    const base = new Float32Array(this.capacity * 3);
    const seed = new Float32Array(this.capacity * 2);
    for (let i = 0; i < this.capacity; i += 1) {
      base[i * 3] = Math.random();
      base[i * 3 + 1] = Math.random();
      base[i * 3 + 2] = Math.random();
      seed[i * 2] = Math.random();
      seed[i * 2 + 1] = Math.random();
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(base, 3));
    geometry.setAttribute('aSeed', new THREE.BufferAttribute(seed, 2));
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uCamera: { value: new THREE.Vector3() },
        uTime: { value: 0 },
        uBox: { value: new THREE.Vector3(54, 28, 54) },
        uOpacity: { value: 0 },
        uPixelRatio: { value: 1 },
        uColor: { value: new THREE.Color(0.95, 0.97, 1.0) },
      },
      vertexShader: /* glsl */ `
        attribute vec2 aSeed;
        uniform vec3 uCamera;
        uniform float uTime;
        uniform vec3 uBox;
        uniform float uPixelRatio;
        varying float vAlpha;
        void main() {
          vec3 p = position * uBox;
          float fallSpeed = mix(2.0, 3.8, aSeed.x);
          vec2 wind = vec2(1.15, 0.55) * mix(0.65, 1.35, aSeed.y);
          vec3 moved = p + vec3(wind.x, -fallSpeed, wind.y) * uTime;
          float phase = aSeed.x * 37.7 + aSeed.y * 19.3;
          float sway = 0.55 + 0.55 * aSeed.y;
          moved.x += sin(uTime * 1.45 + phase) * sway;
          moved.z += cos(uTime * 1.18 + phase * 1.3) * sway;

          vec3 world;
          world.y = uCamera.y - uBox.y * 0.35 + mod(moved.y, uBox.y);
          world.xz = uCamera.xz + mod(moved.xz - uCamera.xz, uBox.xz) - uBox.xz * 0.5;

          vec4 mv = viewMatrix * vec4(world, 1.0);
          float dist = max(1.6, -mv.z);
          float size = mix(0.065, 0.145, aSeed.x * aSeed.y);
          gl_PointSize = clamp(size * uPixelRatio * 220.0 / dist, 1.6, 11.5);
          // Fade out flakes right at the outer box edge so wrap-around is invisible.
          vec2 edge = abs(world.xz - uCamera.xz) / (uBox.xz * 0.5);
          vAlpha = (1.0 - smoothstep(0.78, 1.0, max(edge.x, edge.y))) * mix(0.65, 1.0, aSeed.x);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uOpacity;
        uniform vec3 uColor;
        varying float vAlpha;
        void main() {
          vec2 uv = gl_PointCoord - 0.5;
          float d = length(uv) * 2.0;
          if (d > 1.0) discard;
          float soft = pow(1.0 - d * d, 1.55);
          gl_FragColor = vec4(uColor, uOpacity * vAlpha * soft);
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthWrite: false,
      fog: false,
    });
    this.mesh = new THREE.Points(geometry, this.material);
    this.mesh.name = 'snow';
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.userData.castsShadow = false;
  }

  update(camera: THREE.Camera, time: number, intensity: number, brightness: number, pixelRatio: number): void {
    const visible = intensity > 0.01;
    this.mesh.visible = visible;
    if (!visible) return;
    const u = this.material.uniforms;
    (u.uCamera.value as THREE.Vector3).copy(camera.position);
    u.uTime.value = time % 2000;
    u.uOpacity.value = 0.42 + 0.48 * intensity;
    u.uPixelRatio.value = pixelRatio;
    (u.uColor.value as THREE.Color).setRGB(0.94, 0.97, 1.0).multiplyScalar(0.38 + 0.62 * brightness);
    this.mesh.geometry.setDrawRange(0, Math.ceil(this.capacity * intensity));
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}

interface WeatherSurfaceRootData {
  wettableMaterials?: THREE.MeshStandardMaterial[];
}

const GLOBAL_SNOW_UNIFORM = { value: 0 };

const SNOW_PARS_VERT = /* glsl */ `
#include <common>
varying vec2 vSnowWorldXZ;
varying float vSnowUp;
`;

const SNOW_WORLD_VERT = /* glsl */ `
#include <project_vertex>
{
  vec4 snowWp = vec4( transformed, 1.0 );
  #ifdef USE_BATCHING
    snowWp = batchingMatrix * snowWp;
  #endif
  #ifdef USE_INSTANCING
    snowWp = instanceMatrix * snowWp;
  #endif
  snowWp = modelMatrix * snowWp;
  vSnowWorldXZ = snowWp.xz;
  vSnowUp = inverseTransformDirection( transformedNormal, viewMatrix ).y;
}
`;

const SNOW_PARS_FRAG = /* glsl */ `
#include <common>
uniform float uSnowCover;
varying vec2 vSnowWorldXZ;
varying float vSnowUp;

float snowHash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float snowNoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = snowHash21(i);
  float b = snowHash21(i + vec2(1.0, 0.0));
  float c = snowHash21(i + vec2(0.0, 1.0));
  float d = snowHash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
`;

const SNOW_APPLY_FRAG = /* glsl */ `
#include <roughnessmap_fragment>
if (uSnowCover > 0.002) {
  float snowNormalY = gl_FrontFacing ? vSnowUp : -vSnowUp;
  float snowUpMask = smoothstep(0.26, 0.78, snowNormalY);
  if (snowUpMask > 0.004) {
    float snowNoiseLarge = snowNoise2(vSnowWorldXZ * 0.042);
    float snowNoiseMed   = snowNoise2(vSnowWorldXZ * 0.21 + vec2(17.3, 9.1));
    float snowNoiseFine  = snowNoise2(vSnowWorldXZ * 1.30 + vec2(4.7, 31.2));
    float snowDriftNoise = snowNoiseLarge * 0.52 + snowNoiseMed * 0.33 + snowNoiseFine * 0.15;
    // Darker asphalt warms/resists slightly longer so grass, shoulders & roofs whiten first.
    float snowRoadResist = (1.0 - clamp(dot(diffuseColor.rgb, vec3(0.3333)), 0.0, 1.0)) * 0.17;
    float snowThreshold = 1.03 - uSnowCover * 1.30 + snowRoadResist * (1.0 - uSnowCover);
    float snowMask = snowUpMask * smoothstep(snowThreshold - 0.17, snowThreshold + 0.17, snowDriftNoise);
    vec3 snowTint = vec3(0.895, 0.93, 0.97) * (0.94 + 0.08 * snowNoiseFine);
    float snowMaxBlend = 0.93;
    #ifdef SNOW_ROAD
      // Driven roads never vanish under a white sheet: traffic packs the snow into grey slush
      // with bare dark asphalt patches showing through and lane paint staying readable.
      float snowRutNoise = snowNoise2(vSnowWorldXZ * vec2(0.55, 0.09) + vec2(11.0, 3.0));
      float snowBare = smoothstep(0.42, 0.68, snowRutNoise * 0.6 + snowNoiseMed * 0.4);
      snowMask *= (1.0 - snowBare * 0.85);
      snowTint = mix(vec3(0.50, 0.53, 0.57), vec3(0.80, 0.83, 0.87), snowNoiseFine * 0.6 + snowNoiseLarge * 0.4);
      snowMaxBlend = SNOW_ROAD_MAX;
    #endif
    diffuseColor.rgb = mix(diffuseColor.rgb, snowTint, snowMask * snowMaxBlend);
    roughnessFactor = mix(roughnessFactor, 0.78 - 0.08 * snowNoiseFine, snowMask * snowMaxBlend);
  }
}
`;

/**
 * Attaches the upward-surface patchy snow shader hook to every land/building/foliage
 * MeshStandardMaterial in `root` once before shader precompilation, so snow cover
 * updates mid-drive with zero shader recompilations.
 */
export function installSurfaceWeatherShader(root: THREE.Object3D): THREE.MeshStandardMaterial[] {
  const data = root.userData as WeatherSurfaceRootData;
  if (data.wettableMaterials) {
    return data.wettableMaterials;
  }
  const collected = new Set<THREE.MeshStandardMaterial>();
  root.traverse((object) => {
    const material = (object as THREE.Mesh).material;
    if (!material) return;
    for (const entry of Array.isArray(material) ? material : [material]) {
      const surface = entry as THREE.MeshStandardMaterial;
      if (!surface.isMeshStandardMaterial) continue;
      if (surface.userData.dryRoughness === undefined) {
        surface.userData.dryRoughness = surface.roughness;
        surface.userData.dryColor = surface.color.clone();
      }
      collected.add(surface);

      const dryRough = surface.userData.dryRoughness as number;
      const isLiquidOrGlass = dryRough < 0.30 || (surface.transparent && surface.opacity < 0.88);
      if (!isLiquidOrGlass && !surface.userData.snowShaderInstalled) {
        surface.userData.snowShaderInstalled = true;
        // 'asphalt' = slushy driven road, 'paint' = lane markings stay visible, undefined = full snow.
        const roadKind = surface.userData.snowRoad as 'asphalt' | 'paint' | undefined;
        const roadMax = roadKind === 'paint' ? '0.38' : roadKind === 'asphalt' ? '0.62' : '';
        surface.customProgramCacheKey = () => 'autodrom-surface-snow-v2' + (roadKind ? '-' + roadKind : '');
        surface.onBeforeCompile = (shader) => {
          shader.uniforms.uSnowCover = GLOBAL_SNOW_UNIFORM;
          shader.vertexShader = shader.vertexShader
            .replace('#include <common>', SNOW_PARS_VERT)
            .replace('#include <project_vertex>', SNOW_WORLD_VERT);
          const roadDefines = roadKind ? `#define SNOW_ROAD\n#define SNOW_ROAD_MAX ${roadMax}\n` : '';
          shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', roadDefines + SNOW_PARS_FRAG)
            .replace('#include <roughnessmap_fragment>', SNOW_APPLY_FRAG);
        };
      }
    }
  });
  const surfaces = [...collected];
  data.wettableMaterials = surfaces;
  return surfaces;
}

/**
 * Updates wet ground gloss/darkening and world-space snow accumulation across `root`.
 */
export function applySurfaceWeather(root: THREE.Object3D, wetness: number, snowCover = 0): void {
  const surfaces = installSurfaceWeatherShader(root);
  GLOBAL_SNOW_UNIFORM.value = snowCover;
  // Dampen mirror-wet asphalt gloss where snow is blanketing the surface.
  const effectiveWet = wetness * (1 - snowCover * 0.65);
  for (let i = 0; i < surfaces.length; i += 1) {
    const surface = surfaces[i];
    const dry = surface.userData.dryRoughness as number;
    surface.roughness = Math.max(0.06, THREE.MathUtils.lerp(dry, dry * 0.3, effectiveWet));
    surface.color.copy(surface.userData.dryColor as THREE.Color).multiplyScalar(1 - 0.3 * effectiveWet);
  }
}

/** Backwards-compatible alias. */
export function applyWetness(root: THREE.Object3D, wetness: number): void {
  applySurfaceWeather(root, wetness, 0);
}
