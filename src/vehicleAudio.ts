export interface VehicleAudioState {
  dt: number;
  speedKmh: number;
  rpm: number;
  gear: number;
  throttle: number;
  drift: number;
  rain: number;
  active: boolean;
}

export type SoundLayer = 'idle' | 'load' | 'skid';
type WeatherClip = 'rain' | 'thunder';

export interface AudioClipPreset {
  label: string;
  url: string;
}

export const BUILTIN_CLIP_PRESETS: Record<SoundLayer, readonly AudioClipPreset[]> = {
  load: [
    { label: 'engine-load.ogg (Varsayılan)', url: '/assets/audio/cars/default/engine-load.ogg' },
    { label: 'engine-load 1.ogg', url: '/assets/audio/cars/default/engine-load 1.ogg' },
    { label: 'engine-load 2.ogg', url: '/assets/audio/cars/default/engine-load 2.ogg' },
    { label: 'engine-load 3.ogg', url: '/assets/audio/cars/default/engine-load 3.ogg' },
    { label: 'engine-load 4.ogg', url: '/assets/audio/cars/default/engine-load 4.ogg' },
    { label: 'engine-load 5.ogg', url: '/assets/audio/cars/default/engine-load 5.ogg' },
  ],
  idle: [
    { label: 'engine-idle.ogg (Varsayılan)', url: '/assets/audio/cars/default/engine-idle.ogg' },
    { label: 'engine-idle 1.ogg', url: '/assets/audio/cars/default/engine-idle 1.ogg' },
  ],
  skid: [
    { label: 'tire-skid.ogg (Varsayılan)', url: '/assets/audio/cars/default/tire-skid.ogg' },
  ],
};

export interface AudioTuningParams {
  masterVolume: number;   // 0..1.5 (default 0.70)
  loadVolume: number;     // 0..2.0 multiplier (default 1.0)
  idleVolume: number;     // 0..2.0 multiplier (default 1.0)
  skidVolume: number;     // 0..2.0 multiplier (default 1.0)
  popVolume: number;      // 0..1.5 (default 0.55)
  loadPitch: number;      // 0.5..1.8 playback step scale (default 1.0)
  idlePitch: number;      // 0.5..1.8 playbackRate (default 1.0)
  windowMs: number;       // 50..320 ms granular window (default 160)
  limiterHz: number;      // 6..32 Hz chop rate (default 18)
  popMinRpm: number;      // 1500..6500 RPM (default 3000)
}

export interface AudioTestBenchParams {
  manualOverride: boolean;
  autoSweep: boolean;
  forceLimiter: boolean;
  rpm: number;
  throttle: number;
  drift: number;
}

export interface AudioLayerStatus {
  name: string;
  url: string;
  loaded: boolean;
  durationSec: number;
  gain: number;
}

export interface AudioDebugSnapshot {
  contextState: string;
  usingWorklet: boolean;
  liveRpm: number;
  liveThrottle: number;
  liveDrift: number;
  atLimiter: boolean;
  rainGain: number;
  tuning: AudioTuningParams;
  bench: AudioTestBenchParams;
  layers: Record<SoundLayer, AudioLayerStatus>;
}

export const DEFAULT_AUDIO_TUNING: AudioTuningParams = {
  masterVolume: 0.70,
  loadVolume: 1.0,
  idleVolume: 1.0,
  skidVolume: 1.0,
  popVolume: 0.55,
  loadPitch: 1.0,
  idlePitch: 1.0,
  windowMs: 160,
  limiterHz: 18,
  popMinRpm: 3000,
};

const AUDIO_FILES: Record<SoundLayer, string> = {
  idle: '/assets/audio/cars/default/engine-idle.ogg',
  load: '/assets/audio/cars/default/engine-load.ogg',
  skid: '/assets/audio/cars/default/tire-skid.ogg',
};

const FALLBACK_AUDIO_FILES: Partial<Record<SoundLayer, readonly string[]>> = {
  idle: ['/assets/audio/cars/default/engine-idle 1.ogg'],
};

// Candidate locations checked in order so yagmur.ogg / simsek.ogg work whether placed
// in public/assets/audio/, public/assets/audio/weather/, public/assets/audio/cars/default/, or public/.
const WEATHER_CANDIDATES: Record<WeatherClip, readonly string[]> = {
  rain: [
    '/assets/audio/yagmur.ogg',
    '/assets/audio/weather/yagmur.ogg',
    '/assets/audio/cars/default/yagmur.ogg',
    '/yagmur.ogg',
  ],
  thunder: [
    '/assets/audio/simsek.ogg',
    '/assets/audio/weather/simsek.ogg',
    '/assets/audio/cars/default/simsek.ogg',
    '/simsek.ogg',
  ],
};

const RAIN_MAX_VOLUME = 0.88;
const THUNDER_VOLUME = 0.85;
const WEATHER_RETRY_SECONDS = 6;

const IDLE_RPM = 851;
const REDLINE_RPM = 7050;
// Share of each grain spent crossfading into the next one.
const LOAD_CROSSFADE_SHARE = 0.5;

const SCRUBBER_WORKLET_NAME = 'autodrom-load-scrubber';
const SCRUBBER_WORKLET_CODE = `
class AutodromLoadScrubber extends AudioWorkletProcessor {
  constructor() {
    super();
    this.channels = null;
    this.length = 0;
    this.step = 1;
    this.windowSamples = 2048;
    this.fadeSamples = 1024;
    this.targetOffset = 0;
    this.limiter = false;
    this.limiterHz = 18;
    this.current = 0;
    this.previous = 0;
    this.fade = 1;
    this.counter = 0;
    this.limiterPhase = 0;
    this.port.onmessage = (e) => {
      const msg = e.data;
      if (msg.type === 'init') {
        this.channels = msg.channels;
        this.length = msg.channels[0] ? msg.channels[0].length : 0;
        this.step = msg.step;
        this.windowSamples = msg.windowSamples;
        this.fadeSamples = msg.fadeSamples;
        this.targetOffset = msg.targetOffset;
        this.limiterHz = msg.limiterHz || 18;
        this.current = msg.targetOffset;
      } else if (msg.type === 'state') {
        this.targetOffset = msg.targetOffset;
        this.limiter = msg.limiter;
        if (msg.step > 0) this.step = msg.step;
        if (msg.limiterHz > 0) this.limiterHz = msg.limiterHz;
        if (msg.windowSamples >= 64) {
          this.windowSamples = msg.windowSamples;
          this.fadeSamples = msg.fadeSamples;
        }
      }
    };
  }
  read(ch, pos) {
    const idx = Math.min(this.length - 2, Math.max(0, pos));
    const base = idx | 0;
    const t = idx - base;
    return ch[base] * (1 - t) + ch[base + 1] * t;
  }
  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || !this.channels || this.length < 4) return true;
    const nFrames = out[0].length;
    const nOut = out.length;
    const nIn = this.channels.length;
    for (let i = 0; i < nFrames; i++) {
      if (this.counter >= this.windowSamples - this.fadeSamples || this.current >= this.length - 2) {
        this.previous = this.current;
        this.current = Math.min(this.targetOffset, Math.max(0, this.length - 2 - this.windowSamples * this.step));
        this.fade = 0;
        this.counter = 0;
      }
      let limiterGain = 1;
      if (this.limiter) {
        limiterGain = Math.sin(this.limiterPhase * 6.2831853) > 0.15 ? 1 : 0.28;
        this.limiterPhase += this.limiterHz / sampleRate;
        if (this.limiterPhase >= 1) this.limiterPhase -= 1;
      }
      const fadeIn = this.fade < 1 ? Math.sin(this.fade * 1.5707963) : 1;
      const fadeOut = this.fade < 1 ? Math.cos(this.fade * 1.5707963) : 0;
      for (let c = 0; c < nOut; c++) {
        const input = this.channels[c < nIn ? c : nIn - 1];
        let s = this.read(input, this.current) * fadeIn;
        if (this.fade < 1) s += this.read(input, this.previous) * fadeOut;
        out[c][i] = s * limiterGain;
      }
      this.current += this.step;
      if (this.fade < 1) {
        this.previous += this.step;
        this.fade = Math.min(1, this.fade + 1 / this.fadeSamples);
      }
      this.counter++;
    }
    return true;
  }
}
registerProcessor('${SCRUBBER_WORKLET_NAME}', AutodromLoadScrubber);
`;

const registeredContexts = new WeakSet<AudioContext>();

/** Small Web Audio layer for the player's vehicle. Missing audio files stay silent. */
export class VehicleAudio {
  private context: AudioContext | null = null;
  private master: GainNode | null = null;
  private readonly gains: Partial<Record<SoundLayer, GainNode>> = {};
  private readonly sources: Partial<Record<SoundLayer, AudioBufferSourceNode>> = {};
  private loadScrubber: AudioNode | null = null;
  private loadWorkletPort: MessagePort | null = null;
  private scrubberStarting = false;
  private scrubberGeneration = 0;
  private lastSentOffset = -1;
  private lastSentLimiter = false;
  private lastSentStep = -1;
  private lastSentWindow = -1;
  private lastSentLimiterHz = -1;
  // Where in the recorded sweep the engine's RPM sits (recording samples), and the limiter.
  private readonly loadState = {
    targetOffset: 0,
    limiter: false,
    step: 1,
    windowSamples: 2048,
    fadeSamples: 1024,
    limiterHz: DEFAULT_AUDIO_TUNING.limiterHz,
  };
  private readonly buffers: Partial<Record<SoundLayer, AudioBuffer>> = {};
  private readonly layerNames: Record<SoundLayer, string> = {
    idle: 'engine-idle.ogg',
    load: 'engine-load.ogg',
    skid: 'tire-skid.ogg',
  };
  private readonly layerUrls: Record<SoundLayer, string> = { ...AUDIO_FILES };
  private readonly lastLayerGains: Record<SoundLayer, number> = { idle: 0, load: 0, skid: 0 };
  private lastRainGain = 0;
  private lastLiveThrottle = 0;
  private lastLiveDrift = 0;
  private lastAtLimiter = false;

  private tuning: AudioTuningParams = { ...DEFAULT_AUDIO_TUNING };
  private bench: AudioTestBenchParams = {
    manualOverride: false,
    autoSweep: false,
    forceLimiter: false,
    rpm: 2400,
    throttle: 0.75,
    drift: 0,
  };
  private revBlipTime = -1;
  private sweepPhase = 0;

  private loading: Promise<void> | null = null;
  private downloads: Promise<Partial<Record<SoundLayer, ArrayBuffer>>> | null = null;
  private rpm = IDLE_RPM;
  private disposed = false;
  // Overrun pops/crackles (synthesised, no asset needed).
  private popGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private recentThrottle = 0;   // decaying peak of recent throttle, detects a lift-off
  private overrunTime = -1;      // seconds since the throttle was lifted (-1 = on throttle)
  private nextPopAt = 0;        // context time of the next allowed random crackle
  // Weather audio: seamless rain loop (yagmur.ogg) and one-shot thunder strikes (simsek.ogg).
  private readonly weatherBuffers: Partial<Record<WeatherClip, AudioBuffer>> = {};
  private readonly weatherRaw: Partial<Record<WeatherClip, ArrayBuffer>> = {};
  private rainGain: GainNode | null = null;
  private rainFilter: BiquadFilterNode | null = null;
  private rainSource: AudioBufferSourceNode | null = null;
  private thunderGain: GainNode | null = null;
  private weatherLoading = false;
  private lastWeatherRetryAt = -Infinity;

  /** True when the sound bench is actively generating test audio (even while paused/in menus). */
  get isTestBenchActive(): boolean {
    return this.bench.manualOverride || this.bench.autoSweep || this.bench.forceLimiter || this.revBlipTime >= 0;
  }

  async unlock(): Promise<void> {
    if (this.disposed || typeof window === 'undefined') return;
    try {
      if (!this.context) {
        const AudioContextConstructor = window.AudioContext;
        if (!AudioContextConstructor) return;
        this.context = new AudioContextConstructor();
        this.master = this.context.createGain();
        this.master.gain.value = this.tuning.masterVolume;
        this.master.connect(this.context.destination);
        for (const layer of Object.keys(AUDIO_FILES) as SoundLayer[]) {
          const gain = this.context.createGain();
          gain.gain.value = 0;
          gain.connect(this.master);
          this.gains[layer] = gain;
        }
        this.popGain = this.context.createGain();
        this.popGain.gain.value = this.tuning.popVolume;
        this.popGain.connect(this.master);
        this.noiseBuffer = this.createNoiseBuffer(this.context);

        this.rainFilter = this.context.createBiquadFilter();
        this.rainFilter.type = 'lowpass';
        this.rainFilter.frequency.value = 5000;
        this.rainGain = this.context.createGain();
        this.rainGain.gain.value = 0;
        this.rainFilter.connect(this.rainGain);
        this.rainGain.connect(this.master);

        this.thunderGain = this.context.createGain();
        this.thunderGain.gain.value = THUNDER_VOLUME;
        this.thunderGain.connect(this.master);
      }
      if (this.context.state !== 'running') await this.context.resume();
      this.loading ??= this.loadBuffers();
      await this.loading;
      await this.decodeWeatherBuffers();
      this.startLoops();
    } catch {
      // Audio is optional; browser policy or a missing device must not affect driving.
    }
  }

  update(rawState: VehicleAudioState): void {
    const context = this.context;
    if (!context || context.state !== 'running' || this.disposed) return;

    const dt = Math.max(0, rawState.dt);
    let state = rawState;

    // Handle one-click Rev Blip (0 -> 7050 RPM -> lift-off crackles) or Manual Dyno Bench.
    if (this.revBlipTime >= 0) {
      this.revBlipTime += dt;
      if (this.revBlipTime < 0.72) {
        const ramp = Math.min(1, this.revBlipTime / 0.58);
        const blipRpm = IDLE_RPM + (REDLINE_RPM - IDLE_RPM) * (1 - Math.pow(1 - ramp, 2.1));
        state = {
          ...rawState,
          active: true,
          gear: 1,
          speedKmh: 95,
          rpm: blipRpm,
          throttle: 1,
          drift: this.bench.manualOverride ? this.bench.drift : rawState.drift,
        };
      } else if (this.revBlipTime < 2.15) {
        const fall = Math.min(1, (this.revBlipTime - 0.72) / 1.43);
        const baseFloor = this.bench.manualOverride ? this.bench.rpm : IDLE_RPM;
        const fallRpm = REDLINE_RPM + (baseFloor - REDLINE_RPM) * (1 - Math.exp(-3.1 * fall));
        state = {
          ...rawState,
          active: true,
          gear: 1,
          speedKmh: 75 * (1 - fall),
          rpm: fallRpm,
          throttle: 0,
          drift: this.bench.manualOverride ? this.bench.drift : rawState.drift,
        };
      } else {
        this.revBlipTime = -1;
      }
    }

    if (this.revBlipTime < 0 && (this.bench.manualOverride || this.bench.autoSweep || this.bench.forceLimiter)) {
      if (this.bench.autoSweep) {
        this.sweepPhase = (this.sweepPhase + dt * 0.22) % 1;
        // Smooth triangle dyno sweep: 62% climb up to redline, 38% engine-braking coast down.
        const upShare = 0.62;
        if (this.sweepPhase < upShare) {
          const t = this.sweepPhase / upShare;
          this.bench.rpm = Math.round(IDLE_RPM + (REDLINE_RPM - IDLE_RPM) * t);
          this.bench.throttle = 0.92;
        } else {
          const t = (this.sweepPhase - upShare) / (1 - upShare);
          this.bench.rpm = Math.round(REDLINE_RPM - (REDLINE_RPM - IDLE_RPM) * t);
          this.bench.throttle = 0;
        }
      }
      const targetBenchRpm = this.bench.forceLimiter ? REDLINE_RPM : this.bench.rpm;
      const targetBenchThrottle = this.bench.forceLimiter ? 1 : this.bench.throttle;
      state = {
        ...rawState,
        active: true,
        gear: 1,
        speedKmh: Math.max(rawState.speedKmh, ((targetBenchRpm - IDLE_RPM) / (REDLINE_RPM - IDLE_RPM)) * 180),
        rpm: targetBenchRpm,
        throttle: targetBenchThrottle,
        drift: this.bench.manualOverride ? this.bench.drift : rawState.drift,
      };
    }

    const throttle = state.active ? Math.min(1, Math.max(0, state.throttle)) : 0;
    const speedBlend = Math.min(1, Math.max(0, state.speedKmh / 180));
    const freeRevTarget = IDLE_RPM + throttle * (REDLINE_RPM - IDLE_RPM)
      * (state.gear === 0 ? 1 : speedBlend < 0.06 ? 0.48 : 0.08);
    // In gear the engine model already gives the real rpm (clutch slip, wheelspin, limiter).
    const targetRpm = state.gear === 0 ? freeRevTarget : state.rpm;
    const rpmResponse = state.gear === 0 ? (throttle > 0 ? 7 : 3) : 18;
    this.rpm += (targetRpm - this.rpm) * (1 - Math.exp(-rpmResponse * dt));

    const rpmBlend = Math.min(1, Math.max(0, (this.rpm - IDLE_RPM) / (REDLINE_RPM - IDLE_RPM)));
    const audible = state.active ? 1 : 0;
    const idleGain = audible * (0.23 + (1 - throttle) * 0.08) * (1 - rpmBlend * 0.9) * this.tuning.idleVolume;
    // Off-throttle (engine braking / overrun) floor raised so lifting off stays audible;
    // full-throttle level is unchanged (0.22 + 0.46 = 0.68).
    const loadGain = audible * (0.22 + throttle * 0.46) * (0.28 + rpmBlend * 0.72) * this.tuning.loadVolume;
    const skidGain = audible * Math.min(1, Math.max(0, state.drift)) * 0.55 * this.tuning.skidVolume;
    const atLimiter = this.bench.forceLimiter || this.rpm >= REDLINE_RPM - 30;
    const now = context.currentTime;

    this.lastLayerGains.idle = idleGain;
    this.lastLayerGains.load = loadGain;
    this.lastLayerGains.skid = skidGain;
    this.lastLiveThrottle = throttle;
    this.lastLiveDrift = state.drift;
    this.lastAtLimiter = atLimiter;

    this.setLayer('idle', idleGain, this.tuning.idlePitch, now);
    this.setLayer('load', loadGain, 1, now);
    this.updateLoadScrubber(this.rpm, atLimiter);
    this.setLayer('skid', skidGain, 0.9 + Math.min(0.3, state.drift * 0.3), now);
    this.updateOverrun(state, throttle, now);
    this.updateRainAudio(state.rain, speedBlend, state.active, now);
  }

  updateTuning(changes: Partial<AudioTuningParams>): void {
    this.tuning = { ...this.tuning, ...changes };
    if (this.master && this.context) {
      this.master.gain.setTargetAtTime(this.tuning.masterVolume, this.context.currentTime, 0.04);
    }
    if (this.popGain && this.context) {
      this.popGain.gain.setTargetAtTime(this.tuning.popVolume, this.context.currentTime, 0.04);
    }
  }

  resetTuning(): void {
    this.tuning = { ...DEFAULT_AUDIO_TUNING };
    if (this.master && this.context) {
      this.master.gain.setTargetAtTime(this.tuning.masterVolume, this.context.currentTime, 0.04);
    }
    if (this.popGain && this.context) {
      this.popGain.gain.setTargetAtTime(this.tuning.popVolume, this.context.currentTime, 0.04);
    }
  }

  updateTestBench(changes: Partial<AudioTestBenchParams>): void {
    void this.unlock();
    if (changes.autoSweep === true && !this.bench.autoSweep) {
      this.bench.manualOverride = true;
      this.sweepPhase = Math.max(0, Math.min(0.61, ((this.bench.rpm - IDLE_RPM) / (REDLINE_RPM - IDLE_RPM)) * 0.62));
    }
    this.bench = { ...this.bench, ...changes };
  }

  /** Fires an automatic rev-up to 7,050 RPM followed by lift-off overrun backfires. */
  triggerRevBlip(): void {
    void this.unlock().then(() => {
      this.revBlipTime = 0;
    });
  }

  /** Fires an immediate exhaust crackle/backfire burst for testing pop volume & tone. */
  triggerExhaustPop(count = 4): void {
    void this.unlock().then(() => {
      const context = this.context;
      if (!context || context.state !== 'running' || this.disposed) return;
      let t = context.currentTime + 0.02;
      const clamped = Math.max(1, Math.min(8, Math.round(count)));
      for (let i = 0; i < clamped; i += 1) {
        const strength = (0.95 - i * 0.11) * (0.85 + Math.random() * 0.25);
        this.schedulePop(t, Math.max(0.25, strength));
        t += 0.055 + Math.random() * 0.095;
      }
    });
  }

  /** Hot-swaps a sound layer from a preset URL (e.g. engine-load 2.ogg) in real time. */
  async loadPresetClip(layer: SoundLayer, url: string, label?: string): Promise<boolean> {
    await this.unlock();
    const context = this.context;
    if (!context || this.disposed) return false;
    try {
      const response = await fetch(url);
      if (!response.ok || (response.headers.get('content-type') ?? '').includes('text/html')) {
        return false;
      }
      const raw = await response.arrayBuffer();
      if (raw.byteLength < 64) return false;
      const decoded = await context.decodeAudioData(raw.slice(0));
      const shortName = label ?? decodeURIComponent(url.split('/').pop() ?? url);
      this.replaceLayerBuffer(layer, decoded, shortName, url);
      return true;
    } catch {
      return false;
    }
  }

  /** Hot-swaps a sound layer from a user-selected local audio File (.ogg / .wav / .mp3). */
  async loadCustomFile(layer: SoundLayer, file: File): Promise<boolean> {
    await this.unlock();
    const context = this.context;
    if (!context || this.disposed) return false;
    try {
      const raw = await file.arrayBuffer();
      if (raw.byteLength < 64) return false;
      const decoded = await context.decodeAudioData(raw.slice(0));
      this.replaceLayerBuffer(layer, decoded, file.name, 'local:' + file.name);
      return true;
    } catch {
      return false;
    }
  }

  private replaceLayerBuffer(layer: SoundLayer, buffer: AudioBuffer, name: string, url: string): void {
    this.buffers[layer] = buffer;
    this.layerNames[layer] = name;
    this.layerUrls[layer] = url;
    if (layer === 'load') {
      this.scrubberGeneration += 1;
      this.scrubberStarting = false;
      this.loadScrubber?.disconnect();
      this.loadScrubber = null;
      this.loadWorkletPort = null;
      this.lastSentOffset = -1;
      this.startLoadScrubber();
      return;
    }
    const existing = this.sources[layer];
    if (existing) {
      try { existing.stop(); } catch { /* ignore */ }
      existing.disconnect();
      delete this.sources[layer];
    }
    this.startLoops();
  }

  getDebugSnapshot(): AudioDebugSnapshot {
    const layerInfo = (layer: SoundLayer): AudioLayerStatus => {
      const buf = this.buffers[layer];
      return {
        name: this.layerNames[layer],
        url: this.layerUrls[layer],
        loaded: Boolean(buf),
        durationSec: buf ? buf.duration : 0,
        gain: this.lastLayerGains[layer],
      };
    };
    return {
      contextState: this.context ? this.context.state : 'uninitialized',
      usingWorklet: Boolean(this.loadWorkletPort),
      liveRpm: Math.round(this.rpm),
      liveThrottle: this.lastLiveThrottle,
      liveDrift: this.lastLiveDrift,
      atLimiter: this.lastAtLimiter,
      rainGain: this.lastRainGain,
      tuning: { ...this.tuning },
      bench: { ...this.bench },
      layers: {
        load: layerInfo('load'),
        idle: layerInfo('idle'),
        skid: layerInfo('skid'),
      },
    };
  }

  /** Plays a one-shot thunder clap (simsek.ogg) with slight natural distance & pitch variation. */
  playThunder(intensity = 1, immediate = false): void {
    void this.unlock().then(() => {
      const context = this.context;
      const out = this.thunderGain;
      if (!context || context.state !== 'running' || !out || this.disposed) return;
      const buffer = this.weatherBuffers.thunder;
      if (!buffer) {
        this.retryMissingWeather(context.currentTime, () => this.playThunder(intensity, true));
        return;
      }
      const now = context.currentTime;
      const delay = immediate ? 0.015 : 0.06 + Math.random() * 0.24;
      const startAt = now + delay;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = 0.88 + Math.random() * 0.22;
      const strikeGain = context.createGain();
      strikeGain.gain.value = Math.min(1.25, Math.max(0.35, intensity)) * (0.85 + Math.random() * 0.25);
      source.connect(strikeGain).connect(out);
      source.onended = () => {
        source.disconnect();
        strikeGain.disconnect();
      };
      source.start(startAt);
    });
  }

  private updateRainAudio(rainAmount: number, speedBlend: number, drivingActive: boolean, now: number): void {
    const rain = Math.min(1, Math.max(0, rainAmount));
    if (rain > 0.01 && !this.weatherBuffers.rain) {
      this.retryMissingWeather(now);
    }
    if (rain > 0.005 && !this.rainSource && this.weatherBuffers.rain) {
      this.startRainLoop();
    }
    if (!this.rainGain || !this.rainFilter) return;
    // Audible right from 5-15% drizzle (~0.17 gain, crisp 3.6+ kHz drops) and scaling steadily
    // up to a loud 0.88 downpour at 100%.
    const focusShare = drivingActive ? 1 : 0.85;
    const intensityCurve = 0.16 + 0.84 * Math.pow(rain, 1.05);
    const targetGain = rain > 0.005
      ? intensityCurve * RAIN_MAX_VOLUME * (1 + 0.16 * speedBlend) * focusShare
      : 0;
    this.lastRainGain = targetGain;
    this.rainGain.gain.setTargetAtTime(targetGain, now, 0.12);
    const cutoffHz = 3600 + rain * 8400 + speedBlend * 1400;
    this.rainFilter.frequency.setTargetAtTime(cutoffHz, now, 0.16);
    if (this.rainSource) {
      const rate = 0.96 + rain * 0.10 + speedBlend * 0.05;
      this.rainSource.playbackRate.setTargetAtTime(rate, now, 0.16);
    }
  }

  /** Lift-off backfire: a burst of pops right after the lift, then sparse crackles while overrunning at high rpm. */
  private updateOverrun(state: VehicleAudioState, throttle: number, now: number): void {
    const dt = Math.max(0, state.dt);
    const wasOnThrottle = this.recentThrottle;
    this.recentThrottle = Math.max(throttle, this.recentThrottle * Math.exp(-dt / 0.35));
    if (!state.active) { this.overrunTime = -1; return; }

    if (throttle > 0.2) { this.overrunTime = -1; return; }
    const popMin = this.tuning.popMinRpm;
    const rpmFactor = Math.min(1, Math.max(0, (this.rpm - popMin) / Math.max(250, REDLINE_RPM - popMin)));
    if (this.overrunTime < 0) {
      // Fresh lift: only a real lift (was clearly on the gas) at decent rpm triggers the burst.
      this.overrunTime = 0;
      if (wasOnThrottle > 0.55 && rpmFactor > 0) {
        const count = 2 + Math.round(rpmFactor * 4 + Math.random() * 2);
        let t = now + 0.04 + Math.random() * 0.06;
        for (let i = 0; i < count; i += 1) {
          this.schedulePop(t, (0.55 + rpmFactor * 0.45) * (1 - i / (count + 2)));
          t += 0.045 + Math.random() * 0.11;
        }
        this.nextPopAt = t + 0.1;
      }
      return;
    }
    this.overrunTime += dt;
    // Sparse crackle while still coasting at high rpm, fading out over ~2.5 s.
    const overrunFade = Math.max(0, 1 - this.overrunTime / 2.5);
    if (rpmFactor > 0.15 && overrunFade > 0 && now >= this.nextPopAt) {
      this.schedulePop(now + 0.01, 0.35 * rpmFactor * overrunFade + 0.1);
      this.nextPopAt = now + 0.08 + Math.random() * 0.35 / Math.max(0.3, rpmFactor);
    }
  }

  private schedulePop(at: number, strength: number): void {
    const context = this.context;
    const out = this.popGain;
    const noise = this.noiseBuffer;
    if (!context || !out || !noise || strength <= 0) return;
    const level = Math.min(1, strength) * (0.8 + Math.random() * 0.4);

    // Sharp crack: a short noise burst through a band-pass, fast exponential decay.
    const source = context.createBufferSource();
    source.buffer = noise;
    source.playbackRate.value = 0.8 + Math.random() * 0.5;
    const band = context.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 900 + Math.random() * 1400;
    band.Q.value = 0.9;
    const crackGain = context.createGain();
    const crackLength = 0.05 + Math.random() * 0.05;
    crackGain.gain.setValueAtTime(0.0001, at);
    crackGain.gain.exponentialRampToValueAtTime(level, at + 0.003);
    crackGain.gain.exponentialRampToValueAtTime(0.0001, at + crackLength);
    source.connect(band).connect(crackGain).connect(out);
    source.start(at, Math.random() * (noise.duration - 0.2), crackLength + 0.02);

    // Low "thump" body of the pop: a quick downward pitch sweep.
    const thump = context.createOscillator();
    thump.type = 'triangle';
    thump.frequency.setValueAtTime(140 + Math.random() * 60, at);
    thump.frequency.exponentialRampToValueAtTime(45, at + 0.08);
    const thumpGain = context.createGain();
    thumpGain.gain.setValueAtTime(0.0001, at);
    thumpGain.gain.exponentialRampToValueAtTime(level * 0.9, at + 0.004);
    thumpGain.gain.exponentialRampToValueAtTime(0.0001, at + 0.1);
    thump.connect(thumpGain).connect(out);
    thump.start(at);
    thump.stop(at + 0.12);
  }

  private createNoiseBuffer(context: AudioContext): AudioBuffer {
    const buffer = context.createBuffer(1, Math.floor(context.sampleRate * 1), context.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i += 1) data[i] = Math.random() * 2 - 1;
    return buffer;
  }

  dispose(): void {
    this.disposed = true;
    for (const source of Object.values(this.sources)) {
      try { source?.stop(); } catch { /* a source may not have started */ }
      source?.disconnect();
    }
    try { this.rainSource?.stop(); } catch { /* may not have started */ }
    this.rainSource?.disconnect();
    this.rainSource = null;
    this.rainFilter?.disconnect();
    this.rainFilter = null;
    this.rainGain?.disconnect();
    this.rainGain = null;
    this.thunderGain?.disconnect();
    this.thunderGain = null;
    this.loadScrubber?.disconnect();
    this.loadScrubber = null;
    this.loadWorkletPort = null;
    this.master?.disconnect();
    this.popGain?.disconnect();
    this.popGain = null;
    for (const gain of Object.values(this.gains)) gain?.disconnect();
    if (this.context && this.context.state !== 'closed') void this.context.close();
    this.context = null;
    this.master = null;
  }

  // Downloads the clips ahead of time (no user gesture needed), so sound can
  // start the moment the first input unlocks the audio context.
  prefetch(): Promise<void> {
    if (!this.downloads) {
      this.downloads = (async () => {
        const files: Partial<Record<SoundLayer, ArrayBuffer>> = {};
        await Promise.all((Object.entries(AUDIO_FILES) as [SoundLayer, string][]).map(async ([layer, primaryUrl]) => {
          const candidates = [primaryUrl, ...(FALLBACK_AUDIO_FILES[layer] ?? [])];
          for (const url of candidates) {
            try {
              const response = await fetch(url);
              if (response.ok && !(response.headers.get('content-type') ?? '').includes('text/html')) {
                const buf = await response.arrayBuffer();
                if (buf.byteLength > 64) {
                  files[layer] = buf;
                  this.layerUrls[layer] = url;
                  this.layerNames[layer] = decodeURIComponent(url.split('/').pop() ?? primaryUrl);
                  break;
                }
              }
            } catch {
              // Try next candidate or silently skip absent clips.
            }
          }
        }));
        await this.fetchMissingWeatherRaw();
        return files;
      })();
    }
    return this.downloads.then(() => undefined);
  }

  private async loadBuffers(): Promise<void> {
    const context = this.context;
    if (!context) return;
    await this.prefetch();
    const files = await this.downloads!;
    await Promise.all((Object.entries(files) as [SoundLayer, ArrayBuffer][]).map(async ([layer, data]) => {
      try {
        // decodeAudioData detaches its input, so decode a copy.
        this.buffers[layer] = await context.decodeAudioData(data.slice(0));
      } catch {
        // Unsupported clip: skip it.
      }
    }));
  }

  private startLoops(): void {
    const context = this.context;
    if (!context || context.state !== 'running' || this.disposed) return;
    for (const layer of Object.keys(AUDIO_FILES) as SoundLayer[]) {
      const buffer = this.buffers[layer];
      const gain = this.gains[layer];
      if (!buffer || !gain || this.sources[layer] || layer === 'load') continue;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      source.connect(gain);
      source.start();
      this.sources[layer] = source;
    }
    this.startRainLoop();
    this.startLoadScrubber();
  }

  private startRainLoop(): void {
    const context = this.context;
    const buffer = this.weatherBuffers.rain;
    const filter = this.rainFilter;
    if (!context || context.state !== 'running' || !buffer || !filter || this.rainSource || this.disposed) return;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.connect(filter);
    source.start();
    this.rainSource = source;
  }

  private async fetchMissingWeatherRaw(): Promise<void> {
    await Promise.all((Object.keys(WEATHER_CANDIDATES) as WeatherClip[]).map(async (clip) => {
      if (this.weatherRaw[clip] || this.weatherBuffers[clip]) return;
      for (const url of WEATHER_CANDIDATES[clip]) {
        try {
          const response = await fetch(url);
          if (!response.ok) continue;
          const contentType = response.headers.get('content-type') ?? '';
          if (contentType.includes('text/html')) continue;
          const buf = await response.arrayBuffer();
          if (buf.byteLength > 64) {
            this.weatherRaw[clip] = buf;
            break;
          }
        } catch {
          // Try next candidate path.
        }
      }
    }));
  }

  private async decodeWeatherBuffers(): Promise<void> {
    const context = this.context;
    if (!context) return;
    await Promise.all((Object.keys(WEATHER_CANDIDATES) as WeatherClip[]).map(async (clip) => {
      if (this.weatherBuffers[clip] || !this.weatherRaw[clip]) return;
      try {
        this.weatherBuffers[clip] = await context.decodeAudioData(this.weatherRaw[clip]!.slice(0));
      } catch {
        delete this.weatherRaw[clip];
      }
    }));
  }

  private retryMissingWeather(now: number, onLoaded?: () => void): void {
    if (this.weatherLoading || now - this.lastWeatherRetryAt < WEATHER_RETRY_SECONDS) return;
    this.lastWeatherRetryAt = now;
    this.weatherLoading = true;
    void (async () => {
      try {
        await this.fetchMissingWeatherRaw();
        await this.decodeWeatherBuffers();
        if (this.weatherBuffers.rain && !this.rainSource) this.startRainLoop();
        if (onLoaded && this.weatherBuffers.thunder) onLoaded();
      } finally {
        this.weatherLoading = false;
      }
    })();
  }

  private computeScrubberTiming(context: AudioContext, buffer: AudioBuffer): {
    step: number;
    windowSamples: number;
    fadeSamples: number;
  } {
    const windowSec = Math.max(0.05, Math.min(0.32, this.tuning.windowMs / 1000));
    const step = (buffer.sampleRate / context.sampleRate) * this.tuning.loadPitch;
    const windowSamples = Math.max(64, Math.floor(Math.min(windowSec, buffer.duration / 2) * context.sampleRate));
    const fadeSamples = Math.max(32, Math.floor(windowSamples * LOAD_CROSSFADE_SHARE));
    return { step, windowSamples, fadeSamples };
  }

  /**
   * Plays the recorded rev sweep at its own speed from the RPM-mapped point. Every
   * window a new grain starts at the current RPM position and the previous one fades
   * out under it (equal-power, half-window overlap), so the tone follows the RPM
   * without clicks and a steady RPM loops one short stretch seamlessly.
   */
  private startLoadScrubber(): void {
    const context = this.context;
    const buffer = this.buffers.load;
    const gain = this.gains.load;
    if (!context || !buffer || !gain || this.loadScrubber || this.scrubberStarting || this.disposed) return;

    const timing = this.computeScrubberTiming(context, buffer);
    this.loadState.step = timing.step;
    this.loadState.windowSamples = timing.windowSamples;
    this.loadState.fadeSamples = timing.fadeSamples;
    this.loadState.limiterHz = this.tuning.limiterHz;
    this.mapLoadRpm(this.rpm, buffer);

    const channelCount = Math.max(1, buffer.numberOfChannels);
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
    const generation = this.scrubberGeneration;

    // Prefer AudioWorkletNode so audio synthesis runs off the main UI/render thread.
    if (context.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      this.scrubberStarting = true;
      void (async () => {
        try {
          if (!registeredContexts.has(context)) {
            const blobUrl = URL.createObjectURL(new Blob([SCRUBBER_WORKLET_CODE], { type: 'application/javascript' }));
            try {
              await context.audioWorklet.addModule(blobUrl);
              registeredContexts.add(context);
            } finally {
              URL.revokeObjectURL(blobUrl);
            }
          }
          if (this.disposed || this.context !== context || generation !== this.scrubberGeneration) return;
          const worklet = new AudioWorkletNode(context, SCRUBBER_WORKLET_NAME, {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [channelCount],
          });
          worklet.port.postMessage({
            type: 'init',
            channels: channels.map((ch) => ch.slice(0)),
            step: this.loadState.step,
            windowSamples: this.loadState.windowSamples,
            fadeSamples: this.loadState.fadeSamples,
            limiterHz: this.loadState.limiterHz,
            targetOffset: this.loadState.targetOffset,
          });
          worklet.connect(gain);
          this.loadScrubber = worklet;
          this.loadWorkletPort = worklet.port;
          this.lastSentOffset = this.loadState.targetOffset;
          this.lastSentLimiter = this.loadState.limiter;
          this.lastSentStep = this.loadState.step;
          this.lastSentWindow = this.loadState.windowSamples;
          this.lastSentLimiterHz = this.loadState.limiterHz;
          return;
        } catch {
          // Fall back to zero-allocation ScriptProcessorNode below.
        } finally {
          if (generation === this.scrubberGeneration) {
            this.scrubberStarting = false;
          }
        }
        if (generation === this.scrubberGeneration) {
          this.startFallbackScriptScrubber(context, buffer, gain, channels);
        }
      })();
      return;
    }

    this.startFallbackScriptScrubber(context, buffer, gain, channels);
  }

  private startFallbackScriptScrubber(
    context: AudioContext,
    buffer: AudioBuffer,
    gain: GainNode,
    channels: Float32Array[],
  ): void {
    if (this.disposed || this.loadScrubber) return;
    const outChannels = Math.max(1, buffer.numberOfChannels);
    const node = context.createScriptProcessor(2048, 0, outChannels);
    const outputs = new Array<Float32Array>(outChannels);
    const length = buffer.length;
    const state = this.loadState;
    let current = state.targetOffset;
    let previous = 0;
    let fade = 1;
    let counter = 0;
    let limiterPhase = 0;

    const read = (channel: Float32Array, position: number): number => {
      const index = Math.min(length - 2, Math.max(0, position));
      const base = index | 0;
      const t = index - base;
      return channel[base] * (1 - t) + channel[base + 1] * t;
    };

    node.onaudioprocess = (event) => {
      const out = event.outputBuffer;
      const sampleRate = out.sampleRate;
      const nCh = out.numberOfChannels;
      const step = state.step;
      const windowSamples = state.windowSamples;
      const fadeSamples = state.fadeSamples;
      for (let c = 0; c < nCh; c += 1) outputs[c] = out.getChannelData(c);
      for (let i = 0; i < out.length; i += 1) {
        if (counter >= windowSamples - fadeSamples || current >= length - 2) {
          previous = current;
          current = Math.min(state.targetOffset, Math.max(0, length - 2 - windowSamples * step));
          fade = 0;
          counter = 0;
        }
        let limiterGain = 1;
        if (state.limiter) {
          limiterGain = Math.sin(limiterPhase * Math.PI * 2) > 0.15 ? 1 : 0.28;
          limiterPhase += state.limiterHz / sampleRate;
          if (limiterPhase >= 1) limiterPhase -= 1;
        }
        const fadeIn = fade < 1 ? Math.sin(fade * Math.PI * 0.5) : 1;
        const fadeOut = fade < 1 ? Math.cos(fade * Math.PI * 0.5) : 0;
        for (let c = 0; c < nCh; c += 1) {
          const input = channels[Math.min(c, channels.length - 1)];
          let sample = read(input, current) * fadeIn;
          if (fade < 1) sample += read(input, previous) * fadeOut;
          outputs[c][i] = sample * limiterGain;
        }
        current += step;
        if (fade < 1) {
          previous += step;
          fade = Math.min(1, fade + 1 / fadeSamples);
        }
        counter += 1;
      }
    };
    node.connect(gain);
    this.loadScrubber = node;
  }

  private updateLoadScrubber(rpm: number, atLimiter: boolean): void {
    const context = this.context;
    const buffer = this.buffers.load;
    if (!context || !buffer || !this.loadScrubber) return;
    const timing = this.computeScrubberTiming(context, buffer);
    this.loadState.step = timing.step;
    this.loadState.windowSamples = timing.windowSamples;
    this.loadState.fadeSamples = timing.fadeSamples;
    this.loadState.limiterHz = this.tuning.limiterHz;
    this.mapLoadRpm(rpm, buffer);
    this.loadState.limiter = atLimiter;

    const changed = Math.abs(this.loadState.targetOffset - this.lastSentOffset) > 24
      || atLimiter !== this.lastSentLimiter
      || Math.abs(this.loadState.step - this.lastSentStep) > 0.001
      || this.loadState.windowSamples !== this.lastSentWindow
      || Math.abs(this.loadState.limiterHz - this.lastSentLimiterHz) > 0.05;

    if (this.loadWorkletPort && changed) {
      this.lastSentOffset = this.loadState.targetOffset;
      this.lastSentLimiter = atLimiter;
      this.lastSentStep = this.loadState.step;
      this.lastSentWindow = this.loadState.windowSamples;
      this.lastSentLimiterHz = this.loadState.limiterHz;
      this.loadWorkletPort.postMessage({
        type: 'state',
        targetOffset: this.loadState.targetOffset,
        limiter: atLimiter,
        step: this.loadState.step,
        windowSamples: this.loadState.windowSamples,
        fadeSamples: this.loadState.fadeSamples,
        limiterHz: this.loadState.limiterHz,
      });
    }
  }

  private mapLoadRpm(rpm: number, buffer: AudioBuffer): void {
    const blend = Math.min(1, Math.max(0, (rpm - IDLE_RPM) / (REDLINE_RPM - IDLE_RPM)));
    const windowSec = Math.max(0.05, Math.min(0.32, this.tuning.windowMs / 1000));
    const windowSize = Math.min(windowSec, buffer.duration / 2);
    this.loadState.targetOffset = blend * Math.max(0, buffer.duration - windowSize) * buffer.sampleRate;
  }

  private setLayer(layer: SoundLayer, volume: number, playbackRate: number, now: number): void {
    const gain = this.gains[layer];
    if (!gain) return;
    // The load layer has no looping source (the RPM scrubber feeds its gain), so its
    // volume must be set even without one; only looping sources take a playback rate.
    gain.gain.setTargetAtTime(volume, now, 0.08);
    this.sources[layer]?.playbackRate.setTargetAtTime(playbackRate, now, 0.08);
  }
}
