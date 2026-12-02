import {
  BUILTIN_CLIP_PRESETS,
  type AudioDebugSnapshot,
  type AudioTestBenchParams,
  type AudioTuningParams,
  type SoundLayer,
} from './vehicleAudio';

export interface AudioDebugPanelCallbacks {
  onChangeTuning: (changes: Partial<AudioTuningParams>) => void;
  onChangeBench: (changes: Partial<AudioTestBenchParams>) => void;
  onSelectPresetClip: (layer: SoundLayer, url: string, label: string) => Promise<boolean>;
  onUploadCustomFile: (layer: SoundLayer, file: File) => Promise<boolean>;
  onRevBlip: () => void;
  onExhaustPop: () => void;
  onThunder: () => void;
  onReset: () => void;
}

interface TuningSliderDef {
  key: keyof AudioTuningParams;
  label: string;
  min: number;
  max: number;
  step: number;
  format: (v: number) => string;
}

const TUNING_SLIDERS: readonly TuningSliderDef[] = [
  { key: 'masterVolume', label: 'Ana Ses (Master)', min: 0, max: 1.5, step: 0.01, format: (v) => `%${Math.round(v * 100)}` },
  { key: 'loadVolume', label: 'Motor Yük Sesi (Load)', min: 0, max: 2.0, step: 0.02, format: (v) => `%${Math.round(v * 100)}` },
  { key: 'idleVolume', label: 'Rölanti Sesi (Idle)', min: 0, max: 2.0, step: 0.02, format: (v) => `%${Math.round(v * 100)}` },
  { key: 'skidVolume', label: 'Lastik Kayma Sesi', min: 0, max: 2.0, step: 0.02, format: (v) => `%${Math.round(v * 100)}` },
  { key: 'popVolume', label: 'Egzoz Patlama (Pop)', min: 0, max: 1.5, step: 0.02, format: (v) => `%${Math.round(v * 100)}` },
  { key: 'loadPitch', label: 'Motor Tonu / Pitch', min: 0.5, max: 1.8, step: 0.01, format: (v) => `${v.toFixed(2)}×` },
  { key: 'idlePitch', label: 'Rölanti Tonu / Pitch', min: 0.5, max: 1.8, step: 0.01, format: (v) => `${v.toFixed(2)}×` },
  { key: 'windowMs', label: 'Granül Penceresi', min: 50, max: 320, step: 5, format: (v) => `${Math.round(v)} ms` },
  { key: 'limiterHz', label: 'Kesici Hızı (Limiter)', min: 6, max: 32, step: 1, format: (v) => `${Math.round(v)} Hz` },
  { key: 'popMinRpm', label: 'Pop Alt Devir', min: 1500, max: 6500, step: 100, format: (v) => `${Math.round(v)} RPM` },
];

const LAYER_META: ReadonlyArray<{ layer: SoundLayer; title: string }> = [
  { layer: 'load', title: 'Motor Yük (Load)' },
  { layer: 'idle', title: 'Rölanti (Idle)' },
  { layer: 'skid', title: 'Lastik (Skid)' },
];

export class AudioDebugPanel {
  private readonly root: HTMLElement;
  private readonly tuningInputs = new Map<keyof AudioTuningParams, HTMLInputElement>();
  private readonly tuningReadouts = new Map<keyof AudioTuningParams, HTMLElement>();

  private readonly manualCheck: HTMLInputElement;
  private readonly benchRpmInput: HTMLInputElement;
  private readonly benchRpmValue: HTMLElement;
  private readonly benchThrottleInput: HTMLInputElement;
  private readonly benchThrottleValue: HTMLElement;
  private readonly benchDriftInput: HTMLInputElement;
  private readonly benchDriftValue: HTMLElement;

  private readonly autoSweepBtn: HTMLButtonElement;
  private readonly forceLimiterBtn: HTMLButtonElement;
  private readonly statusText: HTMLElement;

  private readonly presetSelects = new Map<SoundLayer, HTMLSelectElement>();
  private readonly layerBadges = new Map<SoundLayer, HTMLElement>();

  private readonly liveRpmValue: HTMLElement;
  private readonly liveRpmFill: HTMLElement;
  private readonly limiterBadge: HTMLElement;
  private readonly engineStateBadge: HTMLElement;
  private readonly meterLoadFill: HTMLElement;
  private readonly meterIdleFill: HTMLElement;
  private readonly meterSkidFill: HTMLElement;
  private readonly meterRainFill: HTMLElement;
  private readonly meterLoadText: HTMLElement;
  private readonly meterIdleText: HTMLElement;
  private readonly meterSkidText: HTMLElement;
  private readonly meterRainText: HTMLElement;

  constructor(private readonly callbacks: AudioDebugPanelCallbacks) {
    this.root = document.createElement('aside');
    this.root.className = 'tire-debug-panel audio-debug-panel';
    this.root.hidden = true;

    const clipRowsHtml = LAYER_META.map(({ layer, title }) => {
      const options = BUILTIN_CLIP_PRESETS[layer]
        .map((p) => `<option value="${p.url}">${p.label}</option>`)
        .join('') + '<option value="__custom__" disabled hidden>Özel Dosya</option>';
      return `
        <div class="audio-clip-row" data-layer="${layer}">
          <div class="audio-clip-head">
            <span>${title}</span>
            <em data-layer-badge="${layer}">BEKLİYOR</em>
          </div>
          <div class="audio-clip-controls">
            <select data-preset-select="${layer}">${options}</select>
            <label class="audio-upload-btn" title="Bilgisayardan .ogg / .wav / .mp3 yükle">
              Dosya
              <input type="file" accept="audio/*,.ogg,.wav,.mp3,.flac,.m4a" data-file-input="${layer}" hidden>
            </label>
          </div>
        </div>
      `;
    }).join('');

    const tuningSlidersHtml = TUNING_SLIDERS.map(
      (s) => `
      <label class="tire-debug-row">
        <span><em>${s.label}</em><b data-tuning-val="${s.key}"></b></span>
        <input type="range" min="${s.min}" max="${s.max}" step="${s.step}" data-tuning-slider="${s.key}">
      </label>`,
    ).join('');

    this.root.innerHTML = `
      <header>
        <b>VEHICLE AUDIO TEST</b>
        <span>U ile kapat</span>
      </header>

      <div class="audio-telemetry-box">
        <div class="audio-telemetry-top">
          <span>CANLI MOTOR DEVRİ <b data-live-rpm>851 RPM</b></span>
          <div class="audio-badges">
            <i class="audio-tag" data-limiter-badge hidden>KESİCİ</i>
            <i class="audio-tag is-ok" data-engine-badge>HAZIR</i>
          </div>
        </div>
        <div class="tire-grip-bar audio-rpm-bar"><i data-live-rpm-fill></i></div>
        <div class="audio-meter-grid">
          <div><span>Motor <b data-meter-load-val>%0</b></span><div class="tire-grip-bar"><i data-meter-load></i></div></div>
          <div><span>Rölanti <b data-meter-idle-val>%0</b></span><div class="tire-grip-bar"><i data-meter-idle></i></div></div>
          <div><span>Lastik <b data-meter-skid-val>%0</b></span><div class="tire-grip-bar"><i data-meter-skid></i></div></div>
          <div><span>Yağmur <b data-meter-rain-val>%0</b></span><div class="tire-grip-bar"><i data-meter-rain></i></div></div>
        </div>
      </div>

      <div class="tire-debug-section-title">HIZLI SES TESTLERİ</div>
      <div class="audio-action-grid">
        <button type="button" data-audio-act="blip">Gaz Ver (Blip)</button>
        <button type="button" data-audio-act="sweep">Oto-Sweep</button>
        <button type="button" data-audio-act="limiter">Kesici Tut</button>
        <button type="button" data-audio-act="pop">Egzoz Patlat</button>
        <button type="button" data-audio-act="thunder">Şimşek Sesi</button>
        <button type="button" data-audio-act="reset" class="is-subtle">Sıfırla</button>
      </div>

      <div class="tire-debug-section-title">MANUEL DYNO / DURURKEN DİNLE</div>
      <div class="tire-sliders">
        <label class="audio-toggle-row">
          <span>Manuel Test Modu (Sürüşten Bağımsız)</span>
          <input type="checkbox" data-bench-manual>
        </label>
        <label class="tire-debug-row">
          <span><em>Test Devri (RPM)</em><b data-bench-rpm-val>2400 RPM</b></span>
          <input type="range" min="851" max="7050" step="25" value="2400" data-bench-rpm>
        </label>
        <label class="tire-debug-row">
          <span><em>Gaz Yükü (Throttle)</em><b data-bench-throttle-val>%75</b></span>
          <input type="range" min="0" max="1" step="0.01" value="0.75" data-bench-throttle>
        </label>
        <label class="tire-debug-row">
          <span><em>Lastik Çığlık (Skid)</em><b data-bench-drift-val>%0</b></span>
          <input type="range" min="0" max="1" step="0.01" value="0" data-bench-drift>
        </label>
      </div>

      <div class="tire-debug-section-title">SES DOSYASI SEÇ / YÜKLE (.OGG / .WAV / .MP3)</div>
      <div class="tire-sliders audio-clips-wrap">
        ${clipRowsHtml}
        <div class="audio-status-note" data-audio-status>Kayıtları anında değiştirebilir veya dosya seçebilirsin.</div>
      </div>

      <div class="tire-debug-section-title">SES MİKSERİ & KARAKTER AYARI</div>
      <div class="tire-sliders">${tuningSlidersHtml}</div>
    `;

    this.manualCheck = this.root.querySelector<HTMLInputElement>('[data-bench-manual]')!;
    this.benchRpmInput = this.root.querySelector<HTMLInputElement>('[data-bench-rpm]')!;
    this.benchRpmValue = this.root.querySelector<HTMLElement>('[data-bench-rpm-val]')!;
    this.benchThrottleInput = this.root.querySelector<HTMLInputElement>('[data-bench-throttle]')!;
    this.benchThrottleValue = this.root.querySelector<HTMLElement>('[data-bench-throttle-val]')!;
    this.benchDriftInput = this.root.querySelector<HTMLInputElement>('[data-bench-drift]')!;
    this.benchDriftValue = this.root.querySelector<HTMLElement>('[data-bench-drift-val]')!;

    this.autoSweepBtn = this.root.querySelector<HTMLButtonElement>('[data-audio-act="sweep"]')!;
    this.forceLimiterBtn = this.root.querySelector<HTMLButtonElement>('[data-audio-act="limiter"]')!;
    this.statusText = this.root.querySelector<HTMLElement>('[data-audio-status]')!;

    this.liveRpmValue = this.root.querySelector<HTMLElement>('[data-live-rpm]')!;
    this.liveRpmFill = this.root.querySelector<HTMLElement>('[data-live-rpm-fill]')!;
    this.limiterBadge = this.root.querySelector<HTMLElement>('[data-limiter-badge]')!;
    this.engineStateBadge = this.root.querySelector<HTMLElement>('[data-engine-badge]')!;
    this.meterLoadFill = this.root.querySelector<HTMLElement>('[data-meter-load]')!;
    this.meterIdleFill = this.root.querySelector<HTMLElement>('[data-meter-idle]')!;
    this.meterSkidFill = this.root.querySelector<HTMLElement>('[data-meter-skid]')!;
    this.meterRainFill = this.root.querySelector<HTMLElement>('[data-meter-rain]')!;
    this.meterLoadText = this.root.querySelector<HTMLElement>('[data-meter-load-val]')!;
    this.meterIdleText = this.root.querySelector<HTMLElement>('[data-meter-idle-val]')!;
    this.meterSkidText = this.root.querySelector<HTMLElement>('[data-meter-skid-val]')!;
    this.meterRainText = this.root.querySelector<HTMLElement>('[data-meter-rain-val]')!;

    for (const { layer } of LAYER_META) {
      const sel = this.root.querySelector<HTMLSelectElement>(`[data-preset-select="${layer}"]`)!;
      const badge = this.root.querySelector<HTMLElement>(`[data-layer-badge="${layer}"]`)!;
      const fileIn = this.root.querySelector<HTMLInputElement>(`[data-file-input="${layer}"]`)!;
      this.presetSelects.set(layer, sel);
      this.layerBadges.set(layer, badge);

      sel.addEventListener('change', () => {
        const option = sel.selectedOptions[0];
        const url = sel.value;
        if (!url || url === '__custom__') return;
        const label = option ? option.textContent ?? url : url;
        this.statusText.textContent = `${label} yükleniyor...`;
        void this.callbacks.onSelectPresetClip(layer, url, label).then((ok) => {
          this.statusText.textContent = ok
            ? `Aktif ses: ${label}`
            : `Dosya bulunamadı: ${label}`;
        });
      });

      fileIn.addEventListener('change', () => {
        const file = fileIn.files?.[0];
        if (!file) return;
        this.statusText.textContent = `${file.name} çözülüyor...`;
        void this.callbacks.onUploadCustomFile(layer, file).then((ok) => {
          this.statusText.textContent = ok
            ? `Özel ses yüklendi: ${file.name}`
            : `Ses çözülemedi: ${file.name}`;
          fileIn.value = '';
        });
      });
    }

    for (const def of TUNING_SLIDERS) {
      const input = this.root.querySelector<HTMLInputElement>(`[data-tuning-slider="${def.key}"]`)!;
      const valEl = this.root.querySelector<HTMLElement>(`[data-tuning-val="${def.key}"]`)!;
      this.tuningInputs.set(def.key, input);
      this.tuningReadouts.set(def.key, valEl);
      input.addEventListener('input', () => {
        const val = Number(input.value);
        valEl.textContent = def.format(val);
        this.callbacks.onChangeTuning({ [def.key]: val });
      });
    }

    this.manualCheck.addEventListener('change', () => {
      const enabled = this.manualCheck.checked;
      this.callbacks.onChangeBench({
        manualOverride: enabled,
        ...(enabled ? {} : { autoSweep: false, forceLimiter: false }),
      });
    });

    this.benchRpmInput.addEventListener('input', () => {
      const rpm = Number(this.benchRpmInput.value);
      this.benchRpmValue.textContent = `${Math.round(rpm)} RPM`;
      this.manualCheck.checked = true;
      this.autoSweepBtn.classList.remove('is-active');
      this.callbacks.onChangeBench({ manualOverride: true, autoSweep: false, rpm });
    });

    this.benchThrottleInput.addEventListener('input', () => {
      const throttle = Number(this.benchThrottleInput.value);
      this.benchThrottleValue.textContent = `%${Math.round(throttle * 100)}`;
      this.manualCheck.checked = true;
      this.callbacks.onChangeBench({ manualOverride: true, throttle });
    });

    this.benchDriftInput.addEventListener('input', () => {
      const drift = Number(this.benchDriftInput.value);
      this.benchDriftValue.textContent = `%${Math.round(drift * 100)}`;
      this.manualCheck.checked = true;
      this.callbacks.onChangeBench({ manualOverride: true, drift });
    });

    this.root.querySelector<HTMLButtonElement>('[data-audio-act="blip"]')?.addEventListener('click', () => {
      this.callbacks.onRevBlip();
    });
    this.autoSweepBtn.addEventListener('click', () => {
      const next = !this.autoSweepBtn.classList.contains('is-active');
      this.autoSweepBtn.classList.toggle('is-active', next);
      if (next) this.manualCheck.checked = true;
      this.callbacks.onChangeBench({ autoSweep: next, ...(next ? { manualOverride: true } : {}) });
    });
    this.forceLimiterBtn.addEventListener('click', () => {
      const next = !this.forceLimiterBtn.classList.contains('is-active');
      this.forceLimiterBtn.classList.toggle('is-active', next);
      if (next) this.manualCheck.checked = true;
      this.callbacks.onChangeBench({ forceLimiter: next, ...(next ? { manualOverride: true } : {}) });
    });
    this.root.querySelector<HTMLButtonElement>('[data-audio-act="pop"]')?.addEventListener('click', () => {
      this.callbacks.onExhaustPop();
    });
    this.root.querySelector<HTMLButtonElement>('[data-audio-act="thunder"]')?.addEventListener('click', () => {
      this.callbacks.onThunder();
    });
    this.root.querySelector<HTMLButtonElement>('[data-audio-act="reset"]')?.addEventListener('click', () => {
      this.callbacks.onReset();
      this.statusText.textContent = 'Ses mikseri ve test tezgâhı sıfırlandı.';
    });

    for (const type of ['keydown', 'keyup', 'pointerdown'] as const) {
      this.root.addEventListener(type, (event) => {
        if (
          event instanceof KeyboardEvent
          && (event.key.toLowerCase() === 'u' || event.code === 'KeyU' || event.key === 'Escape')
        ) {
          return;
        }
        event.stopPropagation();
      });
    }

    document.body.appendChild(this.root);
  }

  get open(): boolean {
    return !this.root.hidden;
  }

  setOpen(open: boolean): void {
    this.root.hidden = !open;
  }

  toggle(): boolean {
    this.root.hidden = !this.root.hidden;
    return this.open;
  }

  syncControls(snapshot: AudioDebugSnapshot): void {
    for (const def of TUNING_SLIDERS) {
      const val = snapshot.tuning[def.key];
      const input = this.tuningInputs.get(def.key);
      const valEl = this.tuningReadouts.get(def.key);
      if (input && document.activeElement !== input) input.value = String(val);
      if (valEl) valEl.textContent = def.format(val);
    }

    this.manualCheck.checked = snapshot.bench.manualOverride;
    this.autoSweepBtn.classList.toggle('is-active', snapshot.bench.autoSweep);
    this.forceLimiterBtn.classList.toggle('is-active', snapshot.bench.forceLimiter);

    if (document.activeElement !== this.benchRpmInput) {
      this.benchRpmInput.value = String(Math.round(snapshot.bench.rpm));
      this.benchRpmValue.textContent = `${Math.round(snapshot.bench.rpm)} RPM`;
    }
    if (document.activeElement !== this.benchThrottleInput) {
      this.benchThrottleInput.value = String(snapshot.bench.throttle);
      this.benchThrottleValue.textContent = `%${Math.round(snapshot.bench.throttle * 100)}`;
    }
    if (document.activeElement !== this.benchDriftInput) {
      this.benchDriftInput.value = String(snapshot.bench.drift);
      this.benchDriftValue.textContent = `%${Math.round(snapshot.bench.drift * 100)}`;
    }

    for (const { layer } of LAYER_META) {
      const info = snapshot.layers[layer];
      const sel = this.presetSelects.get(layer);
      if (sel && document.activeElement !== sel) {
        const hasMatch = Array.from(sel.options).some((opt) => opt.value === info.url);
        if (hasMatch) {
          sel.value = info.url;
        } else {
          const customOpt = sel.querySelector<HTMLOptionElement>('option[value="__custom__"]');
          if (customOpt) {
            customOpt.hidden = false;
            customOpt.disabled = false;
            customOpt.textContent = `Özel: ${info.name}`;
          }
          sel.value = '__custom__';
        }
      }
    }

    this.updateTelemetry(snapshot);
  }

  updateTelemetry(snapshot: AudioDebugSnapshot): void {
    this.liveRpmValue.textContent = `${snapshot.liveRpm} RPM`;
    const rpmShare = Math.min(1, Math.max(0, (snapshot.liveRpm - 851) / (7050 - 851)));
    this.liveRpmFill.style.width = `${Math.round(rpmShare * 100)}%`;
    this.liveRpmFill.style.background = snapshot.atLimiter
      ? '#ff6b5b'
      : rpmShare > 0.82
        ? '#f2be5c'
        : '#7be3a2';

    this.limiterBadge.hidden = !snapshot.atLimiter;
    const isRunning = snapshot.contextState === 'running';
    this.engineStateBadge.textContent = isRunning
      ? (snapshot.usingWorklet ? 'AKTİF · WORKLET' : 'AKTİF · SCRIPT')
      : 'DOKUN / GAZ VER';
    this.engineStateBadge.classList.toggle('is-ok', isRunning);

    if (snapshot.bench.autoSweep && document.activeElement !== this.benchRpmInput) {
      this.benchRpmInput.value = String(Math.round(snapshot.bench.rpm));
      this.benchRpmValue.textContent = `${Math.round(snapshot.bench.rpm)} RPM`;
      this.benchThrottleInput.value = String(snapshot.bench.throttle);
      this.benchThrottleValue.textContent = `%${Math.round(snapshot.bench.throttle * 100)}`;
    }

    const setMeter = (fill: HTMLElement, text: HTMLElement, gain: number): void => {
      const pct = Math.min(100, Math.max(0, Math.round(gain * 100)));
      fill.style.width = `${pct}%`;
      text.textContent = `%${pct}`;
    };
    setMeter(this.meterLoadFill, this.meterLoadText, snapshot.layers.load.gain);
    setMeter(this.meterIdleFill, this.meterIdleText, snapshot.layers.idle.gain);
    setMeter(this.meterSkidFill, this.meterSkidText, snapshot.layers.skid.gain);
    setMeter(this.meterRainFill, this.meterRainText, snapshot.rainGain);

    for (const { layer } of LAYER_META) {
      const info = snapshot.layers[layer];
      const badge = this.layerBadges.get(layer);
      if (!badge) continue;
      if (info.loaded) {
        badge.textContent = `${info.durationSec.toFixed(1)} sn`;
        badge.className = 'is-loaded';
      } else {
        badge.textContent = 'YOK';
        badge.className = 'is-missing';
      }
    }
  }
}
