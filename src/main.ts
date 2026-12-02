import './styles.css';
import { DriveEngine, type Telemetry } from './engine';
import { STARTER_VEHICLES, VEHICLES, type MapId, type VehicleSpec } from './data';
import { isValidMap, saveGame, loadSave, loadSettings, saveSettings, type SaveData, type GameSettings } from './save';
import { GameInterface, type Screen, type UiAction, type UiSnapshot } from './ui';
import { MultiplayerClient } from './multiplayer';
import { DebugPanel } from './debugPanel';
import { TireDebugPanel } from './tireDebugPanel';
import { StancePanel } from './stancePanel';
import { AudioDebugPanel } from './audioDebugPanel';

const gameHost = document.querySelector<HTMLElement>('#game');
const uiHost = document.querySelector<HTMLElement>('#interface');
if (!gameHost || !uiHost) throw new Error('Game surface is missing');

let save: SaveData = loadSave();
let settings: GameSettings = loadSettings();
let currentMap: MapId = save.map;
let activeVehicle: VehicleSpec = VEHICLES.find((vehicle) => vehicle.id === save.activeVehicleId) ?? STARTER_VEHICLES[0];
let currentScreen: Screen = 'main';
let returnScreen: Screen = 'main';
let ui: GameInterface | null = null;
let devCodeResumeDriving = false;
let lastTelemetry: Telemetry = { speedKmh: 0, gear: 1, rpm: 850, drifting: false, tcsActive: false };
const purchaseLocks = new Set<string>();

function isMobileViewport(): boolean {
  return window.matchMedia('(max-width: 820px) and (pointer: coarse)').matches || window.matchMedia('(max-width: 600px)').matches;
}

function requestMobileFullscreen(): void {
  if (!isMobileViewport() || document.fullscreenElement || !document.documentElement.requestFullscreen) return;
  void document.documentElement.requestFullscreen().catch(() => undefined);
}

// Browsers that require a user gesture reject this initial attempt; start/select actions retry it.
requestMobileFullscreen();

function snapshot(): UiSnapshot {
  return { save, settings, map: currentMap, activeVehicle };
}

function updateUi(renderModal = true): void {
  ui?.updateSnapshot(snapshot(), renderModal);
}

const engine = new DriveEngine(gameHost, activeVehicle, currentMap, settings, {
  onIncome: (amount) => {
    save.cash += amount;
    saveGame(save);
    updateUi(false);
    ui?.showIncome(amount);
  },
  onDriftComplete: (score, payout, maxMultiplier) => {
    save.cash += payout;
    saveGame(save);
    updateUi(false);
    ui?.showIncome(payout, 'DRİFT ÖDÜLÜ (%30)');
    ui?.showMessage(
      'DRİFT SERİSİ TAMAMLANDI',
      score.toLocaleString('tr-TR') + ' puan (×' + maxMultiplier.toFixed(1) + ') · +₺' + payout.toLocaleString('tr-TR') + ' kazandın.',
      false,
    );
  },
  onMissionComplete: (amount) => {
    save.cash += amount;
    saveGame(save);
    updateUi(false);
    ui?.showMessage('HIZ GÖREVİ TAMAMLANDI', '200 km/sa hız kapısından geçtin. ₺' + amount.toLocaleString('tr-TR') + ' kazandın.', false);
  },
  onMissionFailed: () => {
    ui?.showMessage('HIZ YETERSİZ', '₺5.000 ödül için hız kapısından en az 200 km/sa ile geç.', true);
  },
  onDevCode: () => toggleDevCodePanel(),
  onToggleTcs: () => {
    const tcsOn = engine.toggleTcs();
    ui?.setTcsEnabled(tcsOn, true);
  },
  onDebugPanel: () => toggleDebugPanel(),
  onTireDebugPanel: () => toggleTireDebugPanel(),
  onStancePanel: () => toggleStancePanel(),
  onAudioDebugPanel: () => toggleAudioDebugPanel(),
  onCameraModeChange: (mode) => ui?.setCameraMode(mode),
  onTelemetry: (telemetry) => {
    lastTelemetry = telemetry;
    ui?.updateTelemetry(telemetry);
    if (tireDebugPanel.open) {
      tireDebugPanel.updateTelemetry(engine.getTireDebugState());
    }
    if (audioDebugPanel.open) {
      audioDebugPanel.updateTelemetry(engine.getVehicleAudio().getDebugSnapshot());
    }
  },
  onEscape: () => {
    if (ui?.isDevCodeOpen()) {
      closeDevCodePanel();
      return;
    }
    if (currentScreen === null) setScreen('pause');
    else if (currentScreen === 'pause') returnToPrevious();
  },
});
const multiplayer = new MultiplayerClient();
engine.setMultiplayer(multiplayer);

ui = new GameInterface(uiHost, snapshot(), {
  onAction: handleAction,
  onControl: (control, pressed) => engine.setTouchControl(control, pressed),
  onSettings: (nextSettings) => {
    settings = nextSettings;
    saveSettings(settings);
    engine.setSettings(settings);
    updateUi(false);
  },
});
multiplayer.setListeners(
  (status, connected) => ui?.setMultiplayerInfo(status, connected, multiplayer.roomCode, multiplayer.playerCount),
  (players) => {
    engine.setRemotePlayers(players);
    ui?.setMultiplayerInfo(multiplayer.statusMessage, multiplayer.isConnected, multiplayer.roomCode, multiplayer.playerCount);
  },
);
ui.updateTelemetry(lastTelemetry);

// Loading screen (markup in index.html): up until the active car, its sounds,
// the map and its shaders are ready, so the game starts without hitches. Shown
// again while a map that streams its model loads.
const loadingScreen = document.querySelector<HTMLElement>('#loading');
const loadingSkipBtn = document.querySelector<HTMLButtonElement>('#loading-skip');
let pendingLoadingUnlock: (() => void) | null = null;

function showLoading(onSkipUnlock?: () => void): void {
  pendingLoadingUnlock = onSkipUnlock ?? null;
  if (!loadingScreen) return;
  reportLoading(0, 'Yükleniyor');
  loadingScreen.classList.remove('done');
}

function reportLoading(share: number, text: string): void {
  if (!loadingScreen) return;
  const value = Math.round(share * 100);
  const fill = loadingScreen.querySelector<HTMLElement>('.loading-fill');
  const label = loadingScreen.querySelector<HTMLElement>('.loading-label');
  const percent = loadingScreen.querySelector<HTMLElement>('.loading-percent');
  if (fill) fill.style.width = value + '%';
  if (label) label.textContent = text;
  if (percent) percent.textContent = value + '%';
  loadingScreen.setAttribute('aria-valuenow', String(value));
}

function hideLoading(): void {
  reportLoading(1, 'Hazır');
  loadingScreen?.classList.add('done');
}

loadingSkipBtn?.addEventListener('click', () => {
  hideLoading();
  const unlock = pendingLoadingUnlock;
  pendingLoadingUnlock = null;
  unlock?.();
});

engine.prepare(reportLoading)
  .catch((error: unknown) => console.warn('Ön yükleme tamamlanamadı:', error))
  .finally(hideLoading);

// Developer panel (P): time of day, weather, snow, renderer numbers.
const debugPanel = new DebugPanel(
  (changes) => {
    engine.setEnvironment(changes);
    debugPanel.showState(engine.getEnvironment());
  },
  () => engine.strikeLightning(),
  (kind) => {
    engine.advanceWeather(kind);
    debugPanel.showState(engine.getEnvironment());
  },
);
let debugTimer = 0;

function refreshDebugPanel(): void {
  debugPanel.showState(engine.getEnvironment());
  debugPanel.showInfo({ ...engine.debugInfo(), quality: settings.quality });
}

function toggleDebugPanel(): void {
  window.clearInterval(debugTimer);
  if (!debugPanel.toggle()) return;
  refreshDebugPanel();
  debugTimer = window.setInterval(refreshDebugPanel, 250);
}

// Tire Physics Debug Panel (L): live compound profiles, per-axle/wheel tuning, 4-wheel telemetry.
const tireDebugPanel = new TireDebugPanel({
  onSelectProfile: (profile) => {
    engine.setTireProfile(profile);
    tireDebugPanel.syncControls(engine.getTireDebugState());
  },
  onSelectTarget: (target) => {
    engine.setTireEditTarget(target);
    tireDebugPanel.syncControls(engine.getTireDebugState());
  },
  onChangeParam: (changes) => {
    engine.updateTireTuning(changes);
  },
  onReset: () => {
    engine.resetTireTuning();
    tireDebugPanel.syncControls(engine.getTireDebugState());
  },
});

function toggleTireDebugPanel(): void {
  if (!tireDebugPanel.toggle()) return;
  const state = engine.getTireDebugState();
  tireDebugPanel.syncControls(state);
  tireDebugPanel.updateTelemetry(state);
}

// Stance & Suspension Modification Panel (I): ride height, camber, offset, wheel scale, toe, springs/ARB.
const stancePanel = new StancePanel({
  onSelectPreset: (preset) => {
    engine.setStancePreset(preset);
    const state = engine.getStanceState();
    stancePanel.syncControls(state.config, state.preset);
  },
  onChange: (changes) => {
    engine.updateStance(changes);
  },
  onReset: () => {
    engine.resetStance();
    const state = engine.getStanceState();
    stancePanel.syncControls(state.config, state.preset);
  },
});

function toggleStancePanel(): void {
  if (!stancePanel.toggle()) return;
  const state = engine.getStanceState();
  stancePanel.syncControls(state.config, state.preset);
}

// Vehicle Audio Test & Mixer Panel (U): clip hot-swap, manual RPM/dyno bench, live mixer & pop/limiter triggers.
const vehicleAudio = engine.getVehicleAudio();
const audioDebugPanel = new AudioDebugPanel({
  onChangeTuning: (changes) => {
    vehicleAudio.updateTuning(changes);
  },
  onChangeBench: (changes) => {
    vehicleAudio.updateTestBench(changes);
    audioDebugPanel.syncControls(vehicleAudio.getDebugSnapshot());
  },
  onSelectPresetClip: async (layer, url, label) => {
    const ok = await vehicleAudio.loadPresetClip(layer, url, label);
    audioDebugPanel.syncControls(vehicleAudio.getDebugSnapshot());
    return ok;
  },
  onUploadCustomFile: async (layer, file) => {
    const ok = await vehicleAudio.loadCustomFile(layer, file);
    audioDebugPanel.syncControls(vehicleAudio.getDebugSnapshot());
    return ok;
  },
  onRevBlip: () => {
    vehicleAudio.triggerRevBlip();
  },
  onExhaustPop: () => {
    vehicleAudio.triggerExhaustPop(4);
  },
  onThunder: () => {
    vehicleAudio.playThunder(1, true);
  },
  onReset: () => {
    vehicleAudio.resetTuning();
    vehicleAudio.updateTestBench({
      manualOverride: false,
      autoSweep: false,
      forceLimiter: false,
      rpm: 2400,
      throttle: 0.75,
      drift: 0,
    });
    audioDebugPanel.syncControls(vehicleAudio.getDebugSnapshot());
  },
});
let audioDebugTimer = 0;

function refreshAudioDebugPanel(): void {
  if (!audioDebugPanel.open) return;
  audioDebugPanel.updateTelemetry(vehicleAudio.getDebugSnapshot());
}

function toggleAudioDebugPanel(): void {
  window.clearInterval(audioDebugTimer);
  if (!audioDebugPanel.toggle()) return;
  void vehicleAudio.unlock().then(() => {
    if (audioDebugPanel.open) {
      audioDebugPanel.syncControls(vehicleAudio.getDebugSnapshot());
    }
  });
  audioDebugPanel.syncControls(vehicleAudio.getDebugSnapshot());
  audioDebugTimer = window.setInterval(refreshAudioDebugPanel, 80);
}

function setAllDebugPanels(open: boolean): void {
  window.clearInterval(debugTimer);
  window.clearInterval(audioDebugTimer);
  debugPanel.setOpen(open);
  tireDebugPanel.setOpen(open);
  stancePanel.setOpen(open);
  audioDebugPanel.setOpen(open);
  if (open) {
    refreshDebugPanel();
    debugTimer = window.setInterval(refreshDebugPanel, 250);
    const tireState = engine.getTireDebugState();
    tireDebugPanel.syncControls(tireState);
    tireDebugPanel.updateTelemetry(tireState);
    const stanceState = engine.getStanceState();
    stancePanel.syncControls(stanceState.config, stanceState.preset);
    void vehicleAudio.unlock();
    audioDebugPanel.syncControls(vehicleAudio.getDebugSnapshot());
    audioDebugTimer = window.setInterval(refreshAudioDebugPanel, 80);
  }
}

function toggleAllDebugPanels(): void {
  const allOpen = debugPanel.open && tireDebugPanel.open && stancePanel.open && audioDebugPanel.open;
  setAllDebugPanels(!allOpen);
}

function toggleDevCodePanel(): void {
  if (!ui) return;
  if (ui.isDevCodeOpen()) {
    closeDevCodePanel();
    return;
  }
  devCodeResumeDriving = currentScreen === null;
  engine.setDrivingEnabled(false);
  ui.openDevCode();
}

function closeDevCodePanel(): void {
  if (!ui?.isDevCodeOpen()) return;
  ui.closeDevCode();
  if (devCodeResumeDriving && currentScreen === null) engine.setDrivingEnabled(true);
  devCodeResumeDriving = false;
}

function setScreen(screen: Screen): void {
  currentScreen = screen;
  ui?.open(screen);
  engine.setDrivingEnabled(screen === null);
}

function openSubscreen(screen: Exclude<Screen, null>): void {
  returnScreen = currentScreen;
  setScreen(screen);
}

function returnToPrevious(): void {
  setScreen(returnScreen);
}

function handleAction(action: UiAction, id?: string, payload?: { playerName?: string; roomCode?: string }): void {
  if (action === 'multiplayer') {
    openSubscreen('multiplayer');
    return;
  }
  if (action === 'multiplayer-create' || action === 'multiplayer-join') {
    const playerName = payload?.playerName ?? 'Sürücü';
    const roomCode = payload?.roomCode ?? '';
    const request = action === 'multiplayer-create'
      ? multiplayer.createRoom(playerName, activeVehicle.id)
      : multiplayer.joinRoom(roomCode, playerName, activeVehicle.id);
    void request;
    return;
  }
  if (action === 'multiplayer-leave') {
    multiplayer.leaveRoom();
    return;
  }
  if (action === 'copy-room') {
    if (multiplayer.roomCode) void navigator.clipboard?.writeText(multiplayer.roomCode);
    return;
  }
  if (action === 'toggle-tcs') {
    const tcsOn = engine.toggleTcs();
    ui?.setTcsEnabled(tcsOn, true);
    return;
  }
  if (action === 'start' || action === 'continue' || action === 'starter' || action === 'select-starter') {
    requestMobileFullscreen();
  }
  if (action === 'shift-up') {
    engine.shiftUp();
    return;
  }
  if (action === 'shift-down') {
    engine.shiftDown();
    return;
  }
  if (action === 'close-dev-code') {
    closeDevCodePanel();
    return;
  }
  if (action === 'redeem-code') {
    if ((id ?? '').trim().toLowerCase() !== 'dev code') {
      ui?.showDevCodeStatus('Kod geçersiz. Tekrar dene.');
      return;
    }
    save.cash += 100_000_000;
    saveGame(save);
    updateUi(false);
    closeDevCodePanel();
    ui?.showMessage('GİZLİ KOD KABUL EDİLDİ', 'Bakiyene ₺100.000.000 eklendi.', false);
    return;
  }
  if (action === 'start' || action === 'continue') {
    if (!save.starterChosen) {
      openSubscreen('starter');
      return;
    }
    void engine.setMap(currentMap);
    if (engine.getVehicle().id !== activeVehicle.id) engine.setVehicle(activeVehicle);
    setScreen(null);
    return;
  }
  if (action === 'starter') {
    if (save.starterChosen) {
      if (engine.getVehicle().id !== activeVehicle.id) engine.setVehicle(activeVehicle);
      setScreen(null);
    } else {
      openSubscreen('starter');
    }
    return;
  }
  if (action === 'select-starter' && id) {
    const selected = STARTER_VEHICLES.find((vehicle) => vehicle.id === id);
    if (!selected || save.starterChosen) return;
    save = {
      ...save,
      cash: 10000,
      ownedVehicles: [selected.id],
      activeVehicleId: selected.id,
      starterChosen: true,
    };
    activeVehicle = selected;
    saveGame(save);
    engine.setVehicle(selected);
    if (tireDebugPanel.open) tireDebugPanel.syncControls(engine.getTireDebugState());
    setScreen(null);
    updateUi(false);
    return;
  }
  if (action === 'pause') {
    if (currentScreen === 'pause') returnToPrevious();
    else openSubscreen('pause');
    return;
  }
  if (action === 'resume') {
    returnScreen = null;
    setScreen(null);
    return;
  }
  if (action === 'close') {
    returnToPrevious();
    return;
  }
  if (action === 'main') {
    returnScreen = 'main';
    setScreen('main');
    return;
  }
  if (action === 'store' || action === 'garage' || action === 'maps' || action === 'settings') {
    const next: Exclude<Screen, null> = action === 'store' ? 'store' : action === 'garage' ? 'garage' : action;
    if (currentScreen !== next) openSubscreen(next);
    return;
  }
  if (action === 'choose-map' && id) {
    if (!isValidMap(id)) return;
    const mapId: MapId = id;
    const previous = returnScreen;
    const switching = mapId !== currentMap;
    currentMap = mapId;
    save.map = mapId;
    saveGame(save);
    const next: Screen = previous === null || previous === 'pause' || previous === 'starter' ? previous : 'main';
    if (!switching) {
      setScreen(next);
      updateUi();
      return;
    }
    // Hold driving under the loading screen until the new map is in place (unless skipped).
    setScreen(next === null ? 'pause' : next);
    updateUi();
    let unlockedEarly = false;
    showLoading(() => {
      unlockedEarly = true;
      if (currentMap === mapId) setScreen(next);
    });
    engine.setMap(mapId, reportLoading)
      .catch((error: unknown) => console.warn('Harita yüklenemedi:', error))
      .finally(() => {
        pendingLoadingUnlock = null;
        hideLoading();
        if (!unlockedEarly && currentMap === mapId) setScreen(next);
      });
    return;
  }
  if (action === 'toggle-all-debug') {
    toggleAllDebugPanels();
    if (save.starterChosen && (returnScreen === null || returnScreen === 'pause')) {
      returnScreen = null;
      setScreen(null);
    }
    return;
  }
  if (action === 'open-debug-env') {
    toggleDebugPanel();
    if (save.starterChosen && (returnScreen === null || returnScreen === 'pause')) {
      returnScreen = null;
      setScreen(null);
    }
    return;
  }
  if (action === 'open-debug-tire') {
    toggleTireDebugPanel();
    if (save.starterChosen && (returnScreen === null || returnScreen === 'pause')) {
      returnScreen = null;
      setScreen(null);
    }
    return;
  }
  if (action === 'open-debug-stance') {
    toggleStancePanel();
    if (save.starterChosen && (returnScreen === null || returnScreen === 'pause')) {
      returnScreen = null;
      setScreen(null);
    }
    return;
  }
  if (action === 'open-debug-audio') {
    toggleAudioDebugPanel();
    if (save.starterChosen && (returnScreen === null || returnScreen === 'pause')) {
      returnScreen = null;
      setScreen(null);
    }
    return;
  }
  if (action === 'open-dev-code') {
    if (save.starterChosen && (returnScreen === null || returnScreen === 'pause')) {
      returnScreen = null;
      setScreen(null);
    }
    toggleDevCodePanel();
    return;
  }
  if (action === 'buy' && id) {
    purchaseVehicle(id);
    return;
  }
  if (action === 'activate' && id) {
    activateVehicle(id);
    return;
  }
  if (action === 'fullscreen') {
    if (!document.fullscreenElement) void document.documentElement.requestFullscreen?.();
    else void document.exitFullscreen?.();
  }
}

function purchaseVehicle(id: string): void {
  if (purchaseLocks.has(id)) return;
  const vehicle = VEHICLES.find((item) => item.id === id);
  if (!vehicle) return;
  if (save.ownedVehicles.includes(id)) {
    activateVehicle(id);
    return;
  }
  if (save.cash < vehicle.price) {
    ui?.showMessage('Bakiye yetersiz', 'Bu araç için ₺' + (vehicle.price - save.cash).toLocaleString('tr-TR') + ' daha kazanmalısın.', true);
    return;
  }
  purchaseLocks.add(id);
  save = { ...save, cash: save.cash - vehicle.price, ownedVehicles: [...save.ownedVehicles, id], activeVehicleId: id };
  activeVehicle = vehicle;
  saveGame(save);
  engine.setVehicle(vehicle);
  if (tireDebugPanel.open) tireDebugPanel.syncControls(engine.getTireDebugState());
  updateUi();
  ui?.showMessage(vehicle.name + ' garaja eklendi', 'Araç bedeli bakiyenden bir kez düşüldü.', false);
  purchaseLocks.delete(id);
}

function activateVehicle(id: string): void {
  if (!save.ownedVehicles.includes(id)) return;
  const vehicle = VEHICLES.find((item) => item.id === id);
  if (!vehicle) return;
  activeVehicle = vehicle;
  save = { ...save, activeVehicleId: id };
  saveGame(save);
  engine.setVehicle(vehicle);
  if (tireDebugPanel.open) tireDebugPanel.syncControls(engine.getTireDebugState());
  updateUi();
}

window.addEventListener('beforeunload', () => {
  save.map = currentMap;
  saveGame(save);
  saveSettings(settings);
  multiplayer.dispose();
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') return;
  if (event.target instanceof HTMLElement && (event.target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName))) return;
});

window.addEventListener('unhandledrejection', (event) => {
  console.error('Oyun işlemi tamamlanamadı:', event.reason);
});
