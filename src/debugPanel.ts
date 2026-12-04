import type { EnvironmentState, WeatherKind } from './environment';

// Developer panel (P): time of day, day/night cycle, automatic dynamic weather,
// rain, snow, snow accumulation, lightning, lens drops, and live renderer stats.

export interface DebugInfo {
  fps: number;
  drawCalls: number;
  triangles: number;
  geometries: number;
  textures: number;
  avgFps: number;
  avgFrameMs: number;
  low1Fps: number;
  avgCpuMs: number;
  framebuffer: string;
  pixelRatio: number;
  webgl: string;
  motionBlur: boolean;
  lampBloom: boolean;
  lensDrops: boolean;
  position: { x: number; y: number; z: number };
  speedKmh: number;
  mapId: string;
  vehicle: string;
  weatherLabel: string;
  wetness: number;
  snowCover: number;
  sun: number;
  fill: number;
  environment: number;
  headlight: number;
  bakes: number;
  quality: string;
}

const CYCLE_OPTIONS: Array<[number, string]> = [[6, '6 dk'], [12, '12 dk'], [24, '24 dk'], [48, '48 dk'], [120, '2 saat']];

function clock(hours: number): string {
  const minutes = Math.floor(hours * 60) % (24 * 60);
  return String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');
}

export class DebugPanel {
  private readonly root: HTMLElement;
  private readonly time: HTMLInputElement;
  private readonly timeValue: HTMLElement;
  private readonly running: HTMLInputElement;
  private readonly cycle: HTMLSelectElement;
  private readonly autoWeather: HTMLInputElement;
  private readonly rain: HTMLInputElement;
  private readonly rainValue: HTMLElement;
  private readonly snow: HTMLInputElement;
  private readonly snowValue: HTMLElement;
  private readonly snowAccum: HTMLInputElement;
  private readonly snowAccumValue: HTMLElement;
  private readonly lightning: HTMLInputElement;
  private readonly lensDrops: HTMLInputElement;
  private readonly stats: HTMLElement;
  private readonly performanceStats: HTMLElement;

  constructor(
    private readonly onChange: (changes: Partial<EnvironmentState>) => void,
    onStrike: () => void,
    onNextWeather?: (specific?: WeatherKind) => void,
  ) {
    this.root = document.createElement('aside');
    this.root.className = 'debug-panel';
    this.root.hidden = true;
    this.root.setAttribute('aria-label', 'Geliştirici paneli');
    this.root.innerHTML =
      '<header><b>DEBUG</b><span>P ile kapat</span></header>' +
      '<label class="debug-row"><span>Saat <b data-time-value>13:00</b></span><input type="range" min="0" max="24" step="0.05" data-time></label>' +
      '<div class="debug-row debug-inline"><label><input type="checkbox" data-running> Gün döngüsü</label>' +
        '<select data-cycle aria-label="Bir günün süresi">' + CYCLE_OPTIONS.map(([minutes, label]) => '<option value="' + minutes + '">' + label + ' = 1 gün</option>').join('') + '</select></div>' +
      '<div class="debug-presets"><button type="button" data-hour="6.4">Şafak</button><button type="button" data-hour="12">Öğle</button><button type="button" data-hour="17.6">Gün batımı</button><button type="button" data-hour="23">Gece</button></div>' +
      '<div class="debug-row debug-inline"><label><input type="checkbox" data-auto-weather> Oto hava döngüsü</label>' +
        '<button type="button" class="debug-button" data-next-weather>Hava değiştir</button></div>' +
      '<div class="debug-presets">' +
        '<button type="button" data-weather="clear">Açık</button>' +
        '<button type="button" data-weather="drizzle">Yağmur</button>' +
        '<button type="button" data-weather="storm">Fırtına</button>' +
        '<button type="button" data-weather="heavy-snow">Karlı</button>' +
      '</div>' +
      '<label class="debug-row"><span>Yağmur <b data-rain-value>0%</b></span><input type="range" min="0" max="1" step="0.01" data-rain></label>' +
      '<label class="debug-row"><span>Kar yağışı <b data-snow-value>0%</b></span><input type="range" min="0" max="1" step="0.01" data-snow></label>' +
      '<label class="debug-row"><span>Kar birikimi (Zemin) <b data-snow-accum-value>0%</b></span><input type="range" min="0" max="1" step="0.01" data-snow-accum></label>' +
      '<div class="debug-row debug-inline"><label><input type="checkbox" data-lightning> Şimşek (yağmur %55+)</label>' +
        '<button type="button" class="debug-button" data-strike>Şimşek çak</button></div>' +
      '<div class="debug-row debug-inline"><label><input type="checkbox" data-lens-drops> Ekranda damlalar</label></div>' +
      '<pre class="debug-stats" data-stats></pre>' +
      '<b class="debug-performance-title">PERFORMANS ÖLÇÜMÜ</b>' +
      '<pre class="debug-stats debug-performance-stats" data-performance></pre>';

    this.time = this.root.querySelector('[data-time]') as HTMLInputElement;
    this.timeValue = this.root.querySelector('[data-time-value]') as HTMLElement;
    this.running = this.root.querySelector('[data-running]') as HTMLInputElement;
    this.cycle = this.root.querySelector('[data-cycle]') as HTMLSelectElement;
    this.autoWeather = this.root.querySelector('[data-auto-weather]') as HTMLInputElement;
    this.rain = this.root.querySelector('[data-rain]') as HTMLInputElement;
    this.rainValue = this.root.querySelector('[data-rain-value]') as HTMLElement;
    this.snow = this.root.querySelector('[data-snow]') as HTMLInputElement;
    this.snowValue = this.root.querySelector('[data-snow-value]') as HTMLElement;
    this.snowAccum = this.root.querySelector('[data-snow-accum]') as HTMLInputElement;
    this.snowAccumValue = this.root.querySelector('[data-snow-accum-value]') as HTMLElement;
    this.stats = this.root.querySelector('[data-stats]') as HTMLElement;
    this.performanceStats = this.root.querySelector('[data-performance]') as HTMLElement;
    this.lightning = this.root.querySelector('[data-lightning]') as HTMLInputElement;
    this.lensDrops = this.root.querySelector('[data-lens-drops]') as HTMLInputElement;

    this.lightning.addEventListener('change', () => this.onChange({ lightning: this.lightning.checked }));
    this.lensDrops.addEventListener('change', () => this.onChange({ lensDrops: this.lensDrops.checked }));
    this.autoWeather.addEventListener('change', () => this.onChange({ autoWeather: this.autoWeather.checked }));
    (this.root.querySelector('[data-strike]') as HTMLButtonElement).addEventListener('click', onStrike);
    (this.root.querySelector('[data-next-weather]') as HTMLButtonElement).addEventListener('click', () => {
      onNextWeather?.();
    });

    this.time.addEventListener('input', () => this.onChange({ timeOfDay: Number(this.time.value) }));
    this.running.addEventListener('change', () => this.onChange({ cycleRunning: this.running.checked }));
    this.cycle.addEventListener('change', () => this.onChange({ cycleMinutes: Number(this.cycle.value) }));

    // Manual weather slider adjustments pause automatic weather override until re-enabled.
    this.rain.addEventListener('input', () => {
      const val = Number(this.rain.value);
      this.autoWeather.checked = false;
      this.onChange({ autoWeather: false, rain: val, ...(val > 0.05 ? { snow: 0 } : {}) });
    });
    this.snow.addEventListener('input', () => {
      const val = Number(this.snow.value);
      this.autoWeather.checked = false;
      this.onChange({ autoWeather: false, snow: val, ...(val > 0.05 ? { rain: 0 } : {}) });
    });
    this.snowAccum.addEventListener('input', () => {
      this.onChange({ snowAccumulation: Number(this.snowAccum.value) });
    });

    this.root.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      const hour = target.closest<HTMLElement>('[data-hour]')?.dataset.hour;
      if (hour !== undefined) {
        this.onChange({ timeOfDay: Number(hour) });
        return;
      }
      const preset = target.closest<HTMLElement>('[data-weather]')?.dataset.weather as WeatherKind | undefined;
      if (preset) {
        this.autoWeather.checked = false;
        if (preset === 'clear') {
          this.onChange({ autoWeather: false, rain: 0, snow: 0 });
        } else if (preset === 'drizzle') {
          this.onChange({ autoWeather: false, rain: 0.35, snow: 0 });
        } else if (preset === 'storm') {
          this.onChange({ autoWeather: false, rain: 0.85, snow: 0 });
        } else if (preset === 'heavy-snow') {
          this.onChange({ autoWeather: false, rain: 0, snow: 0.85 });
        }
      }
    });

    // Keys typed into the panel must not drive the car.
    this.root.addEventListener('keydown', (event) => {
      if (event.key.toLowerCase() !== 'p' && event.key !== 'Escape') event.stopPropagation();
    });
    document.body.appendChild(this.root);
  }

  get open(): boolean {
    return !this.root.hidden;
  }

  toggle(): boolean {
    this.root.hidden = !this.root.hidden;
    return this.open;
  }

  setOpen(open: boolean): void {
    this.root.hidden = !open;
  }

  /** Brings the controls in line with the environment (the clock and weather may be running). */
  showState(state: EnvironmentState): void {
    if (document.activeElement !== this.time) this.time.value = String(state.timeOfDay);
    this.timeValue.textContent = clock(state.timeOfDay);
    this.running.checked = state.cycleRunning;
    if (document.activeElement !== this.cycle) this.cycle.value = String(state.cycleMinutes);
    this.autoWeather.checked = state.autoWeather;
    if (document.activeElement !== this.rain) this.rain.value = String(state.rain);
    this.rainValue.textContent = Math.round(state.rain * 100) + '%';
    if (document.activeElement !== this.snow) this.snow.value = String(state.snow);
    this.snowValue.textContent = Math.round(state.snow * 100) + '%';
    if (document.activeElement !== this.snowAccum) this.snowAccum.value = String(state.snowAccumulation);
    this.snowAccumValue.textContent = Math.round(state.snowAccumulation * 100) + '%';
    this.lightning.checked = state.lightning;
    this.lensDrops.checked = state.lensDrops;
  }

  showInfo(info: DebugInfo): void {
    const p = info.position;
    this.stats.textContent =
      'FPS        ' + info.fps.toFixed(0) + '\n' +
      'Draw call  ' + info.drawCalls + '\n' +
      'Üçgen      ' + info.triangles.toLocaleString('tr-TR') + '\n' +
      'Geometri   ' + info.geometries + '  Doku ' + info.textures + '\n' +
      'Kalite     ' + info.quality + '\n' +
      'Harita     ' + info.mapId + '\n' +
      'Araç       ' + info.vehicle + '\n' +
      'Hız        ' + info.speedKmh.toFixed(0) + ' km/sa\n' +
      'Konum      ' + p.x.toFixed(1) + ', ' + p.y.toFixed(1) + ', ' + p.z.toFixed(1) + '\n' +
      'Hava       ' + info.weatherLabel + '\n' +
      'Islaklık   ' + Math.round(info.wetness * 100) + '%   Kar ' + Math.round(info.snowCover * 100) + '%\n' +
      'Işık       güneş ' + info.sun.toFixed(2) + '  dolgu ' + info.fill.toFixed(2) + '\n' +
      '           ortam ' + info.environment.toFixed(2) + '  far ' + info.headlight.toFixed(0) + '\n' +
      'Ortam bake ' + info.bakes;
    this.performanceStats.textContent =
      `FPS (oyun)  ${info.fps.toFixed(1)}\n` +
      `FPS (ortal.) ${info.avgFps.toFixed(1)}  kare ${info.avgFrameMs.toFixed(2)} ms\n` +
      `FPS (%1 low) ${info.low1Fps.toFixed(1)}  CPU ${info.avgCpuMs.toFixed(2)} ms\n` +
      `Çizim       ${info.drawCalls} çağrı / ${info.triangles.toLocaleString('tr-TR')} üçgen\n` +
      `Bellek      ${info.geometries} geometri / ${info.textures} doku\n` +
      `Framebuffer ${info.framebuffer}  pixel ratio ${info.pixelRatio.toFixed(2)}\n` +
      `WebGL       ${info.webgl}\n` +
      `Efektler    Blur ${info.motionBlur ? 'AÇIK' : 'kapalı'} / Bloom ${info.lampBloom ? 'AÇIK' : 'kapalı'} / Damlalar ${info.lensDrops ? 'AÇIK' : 'kapalı'}\n` +
      'Not: sayaçlar son çizilen kareyi, süre ortalamaları son 600 çizilen kareyi gösterir.';
  }

  dispose(): void {
    this.root.remove();
  }
}
