import { getPreferredLanguage, hasPreloadedLocale, setLanguage, t } from './i18n.js';
import {
  autoResolveModuleForDisc,
  loadCompatibilityCatalog,
  loadCustomModulePair,
  loadPresetsCatalog,
  sanitizeSafeUrl,
} from './core/pluginHost.js';
import { RdkViewport3D } from './core/viewport3d.js';
import { drawTextureUvOverlay } from './core/texture_uv_overlay.js';
import {
  listActionTimelineStates,
  sampleActionScript,
} from './core/actionTimeline.js';
import { RdkViewport2D } from './core/viewport2d.js';
import { cancelAssetPreviews, renderSfxBanks, renderUnifiedAssetsView, renderVideoUiView, renderXaTracks } from './core/mediaViews.js';
import { renderTranscriptView } from './core/transcriptView.js';
import { AssetPreviewRenderer } from './core/previewRenderer.js';
import { buildUnifiedAssetCatalog } from './runtime/assetRegistry.js';
import {
  EmbedApiBridge,
  HttpRangeFile,
  buildEmbedUrl,
  buildIframeSnippet,
  findAssetByQuery,
  isSafeHttpUrl,
  parseEmbedParams,
} from './runtime/embedApi.js';
import { MediaWorkerPool } from './runtime/workerPool.js';
import { adaptSession } from './runtime/sessionAdapter.js';
import { MultiplayerBridge } from './runtime/multiplayer.js';
import { EditorBridge } from './editor/editorBridge.js';
import { exportCanvasToPng, exportJsonFile, exportObject3DToGlb, exportObject3DToObjZip } from './editor/exporters.js';
import { metaSync } from './core/metaSync.js';
import { RdkPipController } from './core/pipPortal.js';
import { initBenchMonitor, isBenchEnabled } from './core/benchMonitor.js';
import {
  HudLayoutManager,
  LAYOUT_MODULES,
  LAYOUT_SLOTS,
  computeAdaptiveColumnWidths,
  createLayoutStateStore,
  installGlobalLayoutApi,
} from './core/hudLayout.js';
import { BsoFluidWave } from './core/bsoWave.js';
import { isCurrentAudioEndedEvent, playAudioForCurrentLoad } from './core/audioPlayback.js';
import { renderMetadataStudio } from './core/metaStudio.js';
import {
  checkAndApplyModuleUpdates,
  getInternalManifestSnapshot,
  loadInternalManifest,
} from './core/moduleRegistry.js';
import {
  clearModelCachesOnly,
  formatBytes,
  inspectStorageAndCaches,
  purgeAllCachesAndReload,
  reloadModulesSoft,
  requestPersistentStorageIfInstalled,
} from './core/cacheManager.js';

import {
  THEME_STORAGE_KEYS,
  THEME_TONES,
  applyCustomThemeVariables,
  clearCustomThemeVariables,
  getMetaThemeColor,
  getTheme,
  getToneBaseTheme,
  hasTheme,
  installGlobalThemeApi,
  listThemes,
  normalizeTone,
  parseAnyThemeJson,
  registerTheme,
  sanitizeBannerCssUrl,
} from './core/themeManager.js';
import {
  initScrollableTabs,
  installGlobalScrollableTabsApi,
  refreshAllScrollableTabs,
  updateScrollableTabsLabels,
} from './core/scrollableTabs.js';
import {
  resolvedDiscHasDifferentGame,
  shouldTrySelectedParserForDisc,
} from './core/experimentalMount.js';

const BACKDROP_KEY = 'rdk.pg.backdrop';
const RENDERER_KEY = 'rdk.pg.renderer';
const ASSET_DENSITY_KEY = 'rdk.pg.assetDensity';
const ASSET_VIEW_KEY = 'rdk.pg.assetView';
const SCENE_ASPECT_KEY = 'rdk.pg.sceneAspect';
const LAYOUT_KEY = 'rdk.pg.layout';
const SCENE_ASPECT_MODES = ['free', '4:3', '16:9'];
const THEME_KEY = THEME_STORAGE_KEYS.theme;
const TONE_KEY = THEME_STORAGE_KEYS.tone;
const PERF_SOLID_KEY = 'rdk.pg.perfSolid';
const PERF_NO_ANIM_KEY = 'rdk.pg.perfNoAnim';
const EXPERIMENTAL_PLOT_KEY = 'rdk.pg.experimentalPlotTools';
const EXPERIMENTAL_MODULES_KEY = 'rdk.pg.experimentalModules';
const EXPERIMENTAL_UNCATALOGUED_DISC_KEY = 'rdk.pg.experimentalUncataloguedDisc';
const EXPERIMENTAL_VIDEO_TEXT_KEY = 'rdk.pg.experimentalVideoText';
const HUD_OPACITY_KEY = 'rdk.pg.hudOpacity';
const AUDIO_VOL_KEY = 'rdk.pg.audioVol';
const PALETTE_KEY = THEME_STORAGE_KEYS.palette;
const AMBIENT_PRESET_KEY = 'rdk.pg.ambientPreset';
const AMBIENT_STOPS_KEY = 'rdk.pg.ambientStops';
const AMBIENT_COLOR_KEYS = ['rdk.pg.ambientColor1', 'rdk.pg.ambientColor2', 'rdk.pg.ambientColor3'];
const AMBIENT_COLOR_IDS = ['opt-ambient-color-1', 'opt-ambient-color-2', 'opt-ambient-color-3'];
const AUDIO_LOOP_KEY = 'rdk.pg.audioLoop';
const AMBIENT_PRESETS = {
  neutral: ['#343539', '#24252a', '#111216'],
  blue: ['#1e526b', '#123248', '#0b1621'],
  jade: ['#35d0a3', '#178b72', '#112822'],
};
const AMBIENT_PRESET_OPTIONS = ['palette', 'neutral', 'blue', 'jade', 'custom'];
const DEFAULT_AMBIENT_COLORS = ['#f59e0b', '#b45309', '#17100a'];
const VIEWPORT_BACKDROPS = ['auto', 'dark', 'slate', 'light'];
const AUDIO_LOOP_MODES = ['off', 'all', 'one'];

function loadSavedSceneAspect() {
  const saved = localStorage.getItem(SCENE_ASPECT_KEY);
  return SCENE_ASPECT_MODES.includes(saved) ? saved : 'free';
}

function loadSavedDensity() {
  const n = Number(localStorage.getItem(ASSET_DENSITY_KEY));
  return Number.isFinite(n) ? Math.max(88, Math.min(240, n)) : 144;
}

function loadSavedHudOpacity() {
  const raw = localStorage.getItem(HUD_OPACITY_KEY);
  if (raw === null) return 0.9;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0.55, Math.min(1, n)) : 0.9;
}

function loadSavedAmbientPreset() {
  const preset = localStorage.getItem(AMBIENT_PRESET_KEY);
  return AMBIENT_PRESET_OPTIONS.includes(preset) ? preset : 'palette';
}

function loadSavedAmbientStops() {
  const stops = Number(localStorage.getItem(AMBIENT_STOPS_KEY));
  return [1, 2, 3].includes(stops) ? stops : 3;
}

function loadSavedAmbientColors() {
  return AMBIENT_COLOR_KEYS.map((key, index) => {
    const color = localStorage.getItem(key);
    return /^#[0-9a-f]{6}$/i.test(color || '') ? color : DEFAULT_AMBIENT_COLORS[index];
  });
}

function loadSavedVolume() {
  const raw = localStorage.getItem(AUDIO_VOL_KEY);
  if (raw === null) return 0.85;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0.85;
}

const layoutStore = createLayoutStateStore({
  initialMode: localStorage.getItem(LAYOUT_KEY) === 'adaptive' ? 'adaptive' : 'standard',
});
const initialLayoutState = layoutStore.getState();

const state = {
  presets: [],
  configsIndexUrl: '',
  parsersBaseUrl: '',
  moduleCtx: null,   // { configUrl, parserUrl, runtime, config, plugin, wasmLoader }
  session: null,
  mountToken: 0,
  centerTab: 'scene3d',
  sceneMode: '3d',
  sceneAspect: loadSavedSceneAspect(),
  scene2DItem: null,
  scene2DPixelated: true,
  assetFilter: 'all',
  assetView: localStorage.getItem(ASSET_VIEW_KEY) === 'list' ? 'list' : 'grid',
  assetDensity: loadSavedDensity(),
  unifiedAssets: [],
  assetSources: ['Resources'],
  assetSource: 'all',
  collapsedLibSources: new Set(),
  assetsImagesLoaded: false,
  cachedImages: null,
  textureStripItems: [],
  uvOverlayEnabled: true,
  compatCatalog: null,
  selectedNodeId: null,
  selectedNodeIds: new Set(),
  selectionAnchorId: null,
  collapsedNodeIds: new Set(),
  activeHierNodes: [],
  rootSelectionRows: [],
  mediaSelection: { video: null, audio: null },
  videoTranscripts: new Map(),
  selectedInfo: null,
  objectUrls: [],
  leftOpen: true,
  rightOpen: true,
  layout: initialLayoutState.mode,
  layoutConfig: initialLayoutState,
  layoutSurface: initialLayoutState.surface || 'floating',
  centerDockTab: null, // null | 'assets' | 'anim' | 'timeline' when moved to centerTabs
  drawerSide: null, // null | 'left' | 'right' on compact viewports
  texCollapsed: false,
  dock: { tab: 'assets', leftTab: 'anim', rightTab: 'assets', collapsed: true, libraryCollapsed: true, fullscreen: false, pinned: false, hasAssets: false, hasAnim: false, hasTimeline: false, savedLeftOpen: null, savedRightOpen: null },
  actionTimeline: null,
  theme: localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark',
  tone: normalizeTone(localStorage.getItem(TONE_KEY), localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark'),
  palette: hasTheme(localStorage.getItem(PALETTE_KEY)) ? localStorage.getItem(PALETTE_KEY) : 'amber',
  ambientPreset: loadSavedAmbientPreset(),
  ambientStops: loadSavedAmbientStops(),
  ambientColors: loadSavedAmbientColors(),
  selectedLabel: 'scene',
  lightbox: { item: null, list: [], index: -1, zoom: 'fit', pixelated: true },
  shareTarget: { type: '3d', asset: '', label: '' },
  metaSubTab: 'summary',
  hudSlideOpen: false,
  openDiscTrayOpen: false,
  remoteFileUrl: '',
  bsoTrayOpen: false,
  bsoListOpen: false,
  hudOpacity: loadSavedHudOpacity(),
  volume: loadSavedVolume(),
  muted: false,
  audioLoopMode: AUDIO_LOOP_MODES.includes(localStorage.getItem(AUDIO_LOOP_KEY)) ? localStorage.getItem(AUDIO_LOOP_KEY) : 'off',
  showExperimentalPlotTools: localStorage.getItem(EXPERIMENTAL_PLOT_KEY) === '1',
  allowExperimentalModules: localStorage.getItem(EXPERIMENTAL_MODULES_KEY) === '1',
  tryUncataloguedDisc: localStorage.getItem(EXPERIMENTAL_UNCATALOGUED_DISC_KEY) === '1',
  experimentalVideoText: localStorage.getItem(EXPERIMENTAL_VIDEO_TEXT_KEY) === '1',
  pipMode: 'inline',
};

const embedParams = parseEmbedParams();
const workerPool = new MediaWorkerPool('./core/workers/mediaWorker.js');
const previewRenderer = new AssetPreviewRenderer(128);
const editorBridge = new EditorBridge();
const multiplayer = new MultiplayerBridge();
let embedBridge = null;
let viewport2D = null;
let sceneViewport2D = null;
let gameCanvasResizeObs = null;

const audioDeck = {
  tracks: [],
  activeTrack: null,
  loadToken: 0,
  loadedToken: null,
  rafId: 0,
  seeking: false,
};

const $ = (id) => document.getElementById(id);
const workbench = $('workbench');
const hudLayoutManager = new HudLayoutManager({
  center: workbench.querySelector('.center'),
  tree: $('pane-left'),
  info: $('pane-right'),
  library: $('bottom-dock'),
  assetsTab: document.querySelector('[data-dock-tab="assets"]'),
  animationTab: document.querySelector('[data-dock-tab="anim"]'),
  timelineTab: document.querySelector('[data-dock-tab="timeline"]'),
  assetsPane: document.querySelector('[data-dock-pane="assets"]'),
  animationPane: document.querySelector('[data-dock-pane="anim"]'),
  timelinePane: document.querySelector('[data-dock-pane="timeline"]'),
  reopenTree: $('btn-adaptive-open-left'),
  reopenInfo: $('btn-adaptive-open-right'),
}, {
  main: $('hud-slot-main'),
  leftSide: $('hud-slot-left-side'),
  rightTopA: $('hud-slot-right-top-a'),
  rightTopB: $('hud-slot-right-top-b'),
  rightBottom: $('hud-slot-right-bottom'),
  rightBottomTabs: $('bottom-dock-tabs'),
  rightBottomContent: $('bottom-dock-content'),
  leftBottomTabs: $('hud-slot-left-bottom-tabs'),
  leftBottomContent: $('hud-slot-left-bottom-content'),
  centerTabs: $('hud-slot-center-tabs'),
  centerDockView: $('hud-slot-center-dock-view'),
  reopenRailLeft: $('hud-reopen-rail-left'),
  reopenRailRight: $('hud-reopen-rail'),
  portraitTools: $('hud-slot-portrait-tools'),
  libraryNotch: $('hud-slot-library-notch'),
});

const DOCK_KEY_TO_MODULE = { assets: 'library', anim: 'anim', timeline: 'timeline' };
const MODULE_TO_DOCK_KEY = { library: 'assets', anim: 'anim', timeline: 'timeline' };
const DOCK_TAB_MODULE = { assets: 'assetsTab', anim: 'animationTab', timeline: 'timelineTab' };
const DOCK_PANE_MODULE = { assets: 'assetsPane', anim: 'animationPane', timeline: 'timelinePane' };

function getDockModuleSlot(dockKey) {
  const modId = DOCK_KEY_TO_MODULE[dockKey];
  return state.layoutConfig?.assignments?.[modId] || (dockKey === 'assets' ? 'rightBottom' : 'leftBottom');
}

function getDockKeysInSlot(slotId) {
  return ['assets', 'anim', 'timeline'].filter((k) => getDockModuleSlot(k) === slotId);
}

function isPortraitLayoutViewport() {
  return window.matchMedia('(orientation: portrait), (max-width: 599px)').matches;
}
const banner = $('status-banner');
const bannerText = $('status-banner-text');

function isPlotModuleContext(ctx) {
  return Boolean(
    ctx?.config?.platform === 'plotsuite'
    || ctx?.config?.plotsuite
    || ctx?.plugin?.id === 'plotsuite-universal'
    || ctx?.plugin?.platform === 'plotsuite'
  );
}

function getDropSubtitle(ctx = state.moduleCtx) {
  const subtitle = state.showExperimentalPlotTools ? t('drop.subtitlePlotTools') : t('drop.subtitle');
  if (!ctx || (!state.showExperimentalPlotTools && isPlotModuleContext(ctx))) return subtitle;
  return `${ctx.config.title} — ${subtitle}`;
}

function isDiscImageFile(file) {
  return /\.(?:bin|img|iso)$/i.test(String(file?.name || ''));
}

function isPlotSuiteFile(file) {
  return /\.(?:plotbook|plottranscript)\.json$/i.test(String(file?.name || ''));
}

function applyExperimentalPlotVisibility() {
  const enabled = state.showExperimentalPlotTools;
  const themeButton = $('btn-import-plot-theme');
  const themeHint = $('plot-theme-hint');
  const readerLabel = $('tab-reader-label');
  if (themeButton) themeButton.hidden = !enabled;
  if (themeHint) themeHint.hidden = !enabled;
  if (readerLabel) readerLabel.textContent = t('tab.reader');
  $('drop-title').textContent = t(enabled ? 'drop.titlePlotTools' : 'drop.title');
  $('opt-experimental-plot').checked = enabled;
  const ctx = state.moduleCtx;
  $('drop-subtitle').textContent = getDropSubtitle(ctx);
  const trayTitle = document.querySelector('.open-disc-tray-title');
  if (trayTitle) trayTitle.textContent = t(enabled ? 'drop.trayTitlePlotTools' : 'nav.openDisc');
  const traySubtitle = document.querySelector('.open-disc-tray-sub');
  if (traySubtitle) traySubtitle.textContent = getDropSubtitle(ctx);
  if (ctx) {
    const hidePlotContext = !enabled && isPlotModuleContext(ctx);
    $('brand-title').textContent = hidePlotContext ? 'RDK.PG' : ctx.config.title;
    setKv($('settings-summary'), buildModuleSummaryRows(ctx));
    syncBrandTitleRail();
  }
  renderSessionInspector(state.session);
  populatePresetModal();
  updateDropBrandingCard();
  renderMetaPanel();
  syncPageMeta();
  syncSlideHudKv();
  pipController.syncTitles();
  syncBsoUI();
  if (state.centerTab === 'reader') renderReaderPanel();
  if ($('compat-modal')?.classList.contains('open') && state.compatCatalog) {
    renderCompatibilityModal(state.compatCatalog);
  }
}

const trayWave = new BsoFluidWave($('bso-tray-wave'));

const pipController = new RdkPipController({
  vpMountEl: $('vp-mount'),
  sceneStageEl: $('scene-frame'),
  dockedHostEl: $('rdk-docked-pip'),
  dockedStageEl: $('rdk-docked-pip-stage'),
  dockedTitleEl: $('rdk-docked-pip-title'),
  floatingOverlayEl: $('bso-hud-tray'),
  getTitle: () => (state.selectedLabel !== 'scene'
    ? state.selectedLabel
    : (!state.showExperimentalPlotTools && isPlotModuleContext(state.moduleCtx)
      ? 'RDK.PG'
      : (state.moduleCtx?.config?.title || 'RDK.PG 3D'))),
  getBackendLabel: () => viewport?.backend || 'WebGL2',
  onRestoreResize: () => viewport.notifyHostTransfer(),
  onStateChange: ({ mode, active }) => {
    state.pipMode = mode;
    const vpBtn = $('btn-vp-pip');
    if (vpBtn) {
      vpBtn.setAttribute('aria-pressed', String(active));
      vpBtn.classList.toggle('active-action', active);
    }
    const hudBtn = $('hud-btn-pip');
    if (hudBtn) {
      hudBtn.setAttribute('aria-pressed', String(active));
      hudBtn.classList.toggle('primary', active);
    }
    if (active && state.hudSlideOpen) setHudSlideOpen(false);
  },
});

function isCompactViewport() {
  return window.matchMedia('(max-width: 767px)').matches;
}

let bannerTimer = 0;

let headerProgressSequence = 0;
const headerProgressTasks = new Map();

function renderHeaderProgress() {
  const progress = $('brand-progress');
  const label = $('brand-progress-label');
  const track = $('brand-progress-track');
  if (!progress || !label || !track) return;

  const tasks = Array.from(headerProgressTasks.values());
  const task = [...tasks].reverse().find((entry) => entry && typeof entry === 'object')
    || tasks[tasks.length - 1];
  const active = Boolean(task);
  progress.classList.toggle('is-idle', !active);
  progress.setAttribute('aria-hidden', String(!active));
  if (!task) {
    label.textContent = '';
    label.removeAttribute('title');
    track.removeAttribute('aria-valuetext');
    return;
  }

  const text = typeof task === 'string'
    ? t(task)
    : `${t(task.key)} · ${task.detail}`;
  label.textContent = text;
  label.title = text;
  track.setAttribute('aria-label', t('progress.label'));
  track.setAttribute('aria-valuetext', text);
}

function beginHeaderProgress(key, detail = '') {
  const id = ++headerProgressSequence;
  headerProgressTasks.set(id, detail ? { key, detail } : key);
  renderHeaderProgress();
  return id;
}

function updateHeaderProgress(id, key, detail = '') {
  if (!headerProgressTasks.has(id)) return;
  headerProgressTasks.set(id, detail ? { key, detail } : key);
  renderHeaderProgress();
}

function endHeaderProgress(id) {
  if (headerProgressTasks.delete(id)) renderHeaderProgress();
}

const parserProgressKeys = new Map([
  ['scanXaTracks', 'progress.scanXa'],
  ['decodeSfxBank', 'progress.decodeAudio'],
  ['decodeXaTrackToWavBlob', 'progress.decodeAudio'],
  ['getS3D', 'progress.loadAsset'],
  ['loadM3D', 'progress.loadAsset'],
  ['getWec', 'progress.loadAsset'],
  ['getM3A', 'progress.loadAsset'],
  ['loadImages', 'progress.syncAssets'],
]);

function trackParserSession(rawSession) {
  if (!rawSession || typeof rawSession !== 'object') return rawSession;
  const wrappedMethods = new Map();
  return new Proxy(rawSession, {
    get(target, property, receiver) {
      const method = Reflect.get(target, property, receiver);
      if (typeof method !== 'function') return method;

      const cached = wrappedMethods.get(property);
      if (cached?.method === method) return cached.wrapper;

      const progressKey = parserProgressKeys.get(property) || 'progress.parserWork';
      const wrapper = (...args) => {
        const result = Reflect.apply(method, target, args);
        if (!result || typeof result.then !== 'function') return result;
        const progressId = beginHeaderProgress(progressKey);
        return Promise.resolve(result).finally(() => endHeaderProgress(progressId));
      };
      wrappedMethods.set(property, { method, wrapper });
      return wrapper;
    },
  });
}

function showBanner(msg, kind = 'error') {
  clearTimeout(bannerTimer);
  bannerText.textContent = msg;
  banner.className = `status-banner visible ${kind}`;
  if (kind === 'info') {
    bannerTimer = window.setTimeout(() => hideBanner(), 2800);
  }
}
function hideBanner() {
  clearTimeout(bannerTimer);
  banner.className = 'status-banner';
}

function syncThemeMetaColor() {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;
  meta.setAttribute('content', getMetaThemeColor(state.palette, state.tone));
}

function syncAudioVisualsTheme() {
  const el = $('audio-deck-el');
  const playing = Boolean(el && !el.paused && !el.ended);
  if (!playing) {
    trayWave.drawStatic();
  }
}

function syncPaletteOptions() {
  const sel = $('opt-palette');
  if (!sel) return;
  const themes = listThemes();
  const current = hasTheme(state.palette) ? state.palette : 'amber';
  sel.innerHTML = '';
  for (const item of themes) {
    const opt = document.createElement('option');
    opt.value = item.id;
    opt.textContent = item.labelKey ? t(item.labelKey) : (item.label || item.id);
    if (item.labelKey) opt.dataset.i18n = item.labelKey;
    sel.appendChild(opt);
  }
  sel.value = current;
}

function syncActiveCustomTokens() {
  const def = getTheme(state.palette);
  if (def && !def.builtin) {
    applyCustomThemeVariables(document.documentElement, def, state.tone);
    if (pipController.pipWindow && !pipController.pipWindow.closed) {
      try { applyCustomThemeVariables(pipController.pipWindow.document.documentElement, def, state.tone); } catch {}
    }
  } else {
    clearCustomThemeVariables(document.documentElement);
    if (pipController.pipWindow && !pipController.pipWindow.closed) {
      try { clearCustomThemeVariables(pipController.pipWindow.document.documentElement); } catch {}
    }
  }
}

function applyTone(tone) {
  const safeTone = normalizeTone(tone, state.theme);
  const baseTheme = getToneBaseTheme(safeTone);
  state.tone = safeTone;
  state.theme = baseTheme;
  document.documentElement.dataset.theme = baseTheme;
  document.documentElement.dataset.tone = safeTone;
  if (pipController.pipWindow && !pipController.pipWindow.closed) {
    try {
      pipController.pipWindow.document.documentElement.dataset.theme = baseTheme;
      pipController.pipWindow.document.documentElement.dataset.tone = safeTone;
    } catch {}
  }
  try {
    localStorage.setItem(THEME_KEY, baseTheme);
    localStorage.setItem(TONE_KEY, safeTone);
  } catch {}
  syncActiveCustomTokens();
  const use = $('theme-toggle-icon')?.querySelector('use');
  if (use) use.setAttribute('href', baseTheme === 'light' ? '#i-moon' : '#i-sun');
  const toneSel = $('opt-theme-tone');
  if (toneSel) toneSel.value = safeTone;
  applyViewportBackdrop();
  syncThemeMetaColor();
  const btn = $('btn-theme-toggle');
  if (btn) {
    const toneLabelKey = safeTone === 'dim' ? 'theme.toneDim' : safeTone === 'soft-light' ? 'theme.toneSoftLight' : baseTheme === 'light' ? 'theme.light' : 'theme.dark';
    btn.title = `${t('theme.toggle')} (${t(toneLabelKey)})`;
  }
  syncAudioVisualsTheme();
  viewport2D?.requestDraw();
}

function applyTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  const targetTone = next === 'light'
    ? (state.tone === 'soft-light' ? 'soft-light' : 'light')
    : (state.tone === 'dim' ? 'dim' : 'dark');
  applyTone(targetTone);
}

function applyPalette(palette) {
  const next = hasTheme(palette) ? String(palette).trim().toLowerCase() : 'amber';
  state.palette = next;
  document.documentElement.dataset.palette = next;
  if (pipController.pipWindow && !pipController.pipWindow.closed) {
    try { pipController.pipWindow.document.documentElement.dataset.palette = next; } catch {}
  }
  try { localStorage.setItem(PALETTE_KEY, next); } catch {}
  syncActiveCustomTokens();
  const sel = $('opt-palette');
  if (sel) sel.value = next;
  syncThemeMetaColor();
  syncAudioVisualsTheme();
}

function hexLuminance(hex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  const toLinear = (c) => {
    const s = parseInt(c, 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(m[1]) + 0.7152 * toLinear(m[2]) + 0.0722 * toLinear(m[3]);
}

function getEffectiveAutoBackdrop() {
  if (state.ambientPreset === 'palette') {
    return state.theme === 'light' ? 'light' : 'dark';
  }
  const themeLum = state.theme === 'light' ? 0.92 : 0.02;
  const lums = state.ambientColors.map((c) => hexLuminance(c) ?? themeLum);
  const avgLum = state.ambientStops === 1
    ? (lums[0] * 0.5 + themeLum * 0.5)
    : state.ambientStops === 2
      ? (lums[0] * 0.45 + lums[2] * 0.55)
      : (lums[0] * 0.25 + lums[1] * 0.45 + lums[2] * 0.30);
  return avgLum > 0.42 ? 'light' : 'dark';
}

function applyViewportBackdrop(mode = $('opt-backdrop')?.value) {
  const selected = VIEWPORT_BACKDROPS.includes(mode) ? mode : 'auto';
  const mount = $('vp-mount');
  if (mount) mount.dataset.backdrop = selected;
  const control = $('opt-backdrop');
  if (control) control.value = selected;
  viewport.setBackdropMode(selected === 'auto' ? getEffectiveAutoBackdrop() : selected);
}

function buildAmbientGradient() {
  const colors = state.ambientStops === 1
    ? [state.ambientColors[0]]
    : state.ambientStops === 2
      ? [state.ambientColors[0], state.ambientColors[2]]
      : state.ambientColors;
  const stops = colors.length === 1
    ? `${colors[0]} 0%, var(--bg-app) 100%`
    : colors.length === 2
      ? `${colors[0]} 0%, ${colors[1]} 100%`
      : `${colors[0]} 0%, ${colors[1]} 56%, ${colors[2]} 100%`;
  return `radial-gradient(ellipse at 50% 34%, ${stops}) fixed`;
}

function syncAmbientControls() {
  const followPalette = state.ambientPreset === 'palette';
  $('opt-ambient-preset').value = state.ambientPreset;
  $('opt-ambient-stops').value = String(state.ambientStops);
  $('ambient-stops-control').hidden = followPalette;
  $('ambient-color-grid').hidden = followPalette;

  const fields = AMBIENT_COLOR_IDS.map((id) => $(id).closest('.theme-color-field'));
  fields.forEach((field, index) => {
    field.hidden = followPalette
      || (state.ambientStops === 1 && index > 0)
      || (state.ambientStops === 2 && index === 1);
    $(AMBIENT_COLOR_IDS[index]).value = state.ambientColors[index];
  });
}

function persistAmbientSettings() {
  try {
    localStorage.setItem(AMBIENT_PRESET_KEY, state.ambientPreset);
    localStorage.setItem(AMBIENT_STOPS_KEY, String(state.ambientStops));
    state.ambientColors.forEach((color, index) => localStorage.setItem(AMBIENT_COLOR_KEYS[index], color));
  } catch (error) {
    showBanner(`${t('theme.saveError')}: ${error.message}`);
  }
}

function applyAmbientBackground() {
  const root = document.documentElement;
  if (state.ambientPreset === 'palette') root.style.removeProperty('--rdk-ambient-gradient');
  else root.style.setProperty('--rdk-ambient-gradient', buildAmbientGradient());

  if (pipController.pipWindow && !pipController.pipWindow.closed) {
    try {
      const pipRoot = pipController.pipWindow.document.documentElement;
      if (state.ambientPreset === 'palette') pipRoot.style.removeProperty('--rdk-ambient-gradient');
      else pipRoot.style.setProperty('--rdk-ambient-gradient', buildAmbientGradient());
    } catch {}
  }
  syncAmbientControls();
  persistAmbientSettings();
  if (($('opt-backdrop')?.value || 'auto') === 'auto') applyViewportBackdrop('auto');
}

function applyHudOpacity(val = state.hudOpacity) {
  const clamped = Number.isFinite(Number(val)) ? Math.max(0.55, Math.min(1, Number(val))) : 0.9;
  state.hudOpacity = clamped;
  document.documentElement.style.setProperty('--rdk-hud-opacity', String(clamped));
  if (pipController.pipWindow && !pipController.pipWindow.closed) {
    try { pipController.pipWindow.document.documentElement.style.setProperty('--rdk-hud-opacity', String(clamped)); } catch {}
  }
  try { localStorage.setItem(HUD_OPACITY_KEY, String(clamped)); } catch {}
  const slider = $('opt-hud-opacity');
  if (slider && Math.abs(Number(slider.value) - clamped) > 0.01) {
    slider.value = String(clamped);
  }
}

function applyPerfProfiles({
  solid = localStorage.getItem(PERF_SOLID_KEY) === '1',
  noAnim = localStorage.getItem(PERF_NO_ANIM_KEY) === '1',
} = {}) {
  document.documentElement.classList.toggle('rdk-perf-solid', Boolean(solid));
  document.documentElement.classList.toggle('rdk-perf-no-anim', Boolean(noAnim));
  if (pipController.pipWindow && !pipController.pipWindow.closed) {
    try {
      pipController.pipWindow.document.documentElement.classList.toggle('rdk-perf-solid', Boolean(solid));
      pipController.pipWindow.document.documentElement.classList.toggle('rdk-perf-no-anim', Boolean(noAnim));
    } catch {}
  }
  const elSolid = $('opt-perf-solid');
  const elNoAnim = $('opt-perf-no-anim');
  if (elSolid) elSolid.checked = Boolean(solid);
  if (elNoAnim) elNoAnim.checked = Boolean(noAnim);
}

function syncPageMeta(assetName = '', assetKind = '') {
  if (embedParams.embed) return;
  const languageCode = t('language.code', 'es');
  const lang = languageCode === 'en' || languageCode === 'pt-BR' ? languageCode : 'es';
  const activeName = assetName || (state.selectedLabel !== 'scene' ? state.selectedLabel : '');
  metaSync.sync({
    lang,
    config: !state.showExperimentalPlotTools && isPlotModuleContext(state.moduleCtx)
      ? null
      : (state.moduleCtx?.config || null),
    assetName: activeName,
    assetKind,
  });
}

function setKv(container, rows) {
  container.innerHTML = '';
  for (const [k, v] of rows) {
    const div = document.createElement('div');
    div.className = 'kv';
    const ke = document.createElement('span'); ke.className = 'k'; ke.textContent = k;
    const ve = document.createElement('span'); ve.className = 'v'; ve.textContent = v;
    div.append(ke, ve);
    container.appendChild(div);
  }
}

const _axesSvgCache = new Map();

function updateAxesSvg({ x, y, z }) {
  const axes = [
    ['x', x, 24],
    ['y', y, 24],
    ['z', z, 24],
  ];
  for (const [k, v, len] of axes) {
    let entry = _axesSvgCache.get(k);
    if (!entry) {
      const line = $(`ax-${k}`);
      const label = $(`tx-${k}`);
      if (!line || !label) continue;
      entry = { line, label, ex: '', ey: '', lx: '', ly: '', op: '' };
      _axesSvgCache.set(k, entry);
    }
    const ex = (v.x * len).toFixed(1);
    const ey = (v.y * len).toFixed(1);
    const lx = (v.x * (len + 7)).toFixed(1);
    const ly = (v.y * (len + 7) + 3).toFixed(1);
    const opacity = v.z < -0.2 ? '0.45' : '1';
    if (entry.ex !== ex) { entry.ex = ex; entry.line.setAttribute('x2', ex); }
    if (entry.ey !== ey) { entry.ey = ey; entry.line.setAttribute('y2', ey); }
    if (entry.lx !== lx) { entry.lx = lx; entry.label.setAttribute('x', lx); }
    if (entry.ly !== ly) { entry.ly = ly; entry.label.setAttribute('y', ly); }
    if (entry.op !== opacity) {
      entry.op = opacity;
      entry.line.setAttribute('opacity', opacity);
      entry.label.setAttribute('opacity', opacity);
    }
  }
}

function updateCenterSafeInsets() {
  const centerEl = workbench?.querySelector('.center');
  if (!centerEl) return;
  const barEl = centerEl.querySelector('.center-bar');
  const barVisible = barEl && getComputedStyle(barEl).display !== 'none';
  const barH = barVisible ? Math.ceil(barEl.getBoundingClientRect().height) : 0;
  centerEl.style.setProperty('--centerbar-h', `${barH}px`);

  // In the unified modular grid, bottom docks occupy their own grid rows rather than overlaying the canvas.
  const dockVisibleInOverlay = false;
  let safeB = 0;
  if (dockVisibleInOverlay) {
    const dockEl = $('bottom-dock');
    const dockRect = dockEl?.getBoundingClientRect();
    const centerRect = centerEl.getBoundingClientRect();
    if (dockRect?.height > 0 && centerRect.height > 0) {
      safeB = Math.max(0, Math.ceil(centerRect.bottom - dockRect.top));
    }
  }
  centerEl.style.setProperty('--hud-safe-b', `${safeB}px`);

  const vpMount = $('vp-mount');
  if (vpMount) {
    const topHud = vpMount.querySelector('.vp-top-hud');
    const mountRect = vpMount.getBoundingClientRect();
    const topHudRect = topHud?.getBoundingClientRect();
    const topHudH = (topHudRect && mountRect.height > 0)
      ? Math.max(44, Math.ceil(topHudRect.bottom - mountRect.top))
      : 74;
    vpMount.style.setProperty('--vp-top-hud-h', `${topHudH}px`);
  }

  if (vpMount && typeof viewport?.setSafeInsets === 'function') {
    if (vpMount.classList.contains('in-pip-stage') || document.body.classList.contains('embed-mode')) {
      viewport.setSafeInsets({ left: 0, top: 0, right: 0, bottom: 0 });
    } else {
      const mountRect = vpMount.getBoundingClientRect();
      if (mountRect.width > 0 && mountRect.height > 0) {
        let safeT = 0;
        const modeHud = $('viewport-mode-bar');
        if (modeHud) {
          const mr = modeHud.getBoundingClientRect();
          if (mr.height > 0) safeT = Math.max(0, Math.round(mr.bottom - mountRect.top + 8));
        }
        viewport.setSafeInsets({
          left: 0,
          top: safeT,
          right: 0,
          bottom: safeB > 0 ? Math.max(0, safeB + 8) : 0,
        });
      }
    }
  }
}

function setDockFullscreen(enabled) {
  const next = Boolean(enabled) && isHudDockOpen('assets');
  if (next === state.dock.fullscreen) return;
  state.dock.fullscreen = next;
  if (!isPortraitLayoutViewport() && !isCompactViewport()) {
    if (next) {
      state.dock.savedLeftOpen = state.leftOpen;
      state.dock.savedRightOpen = state.rightOpen;
      state.leftOpen = false;
      state.rightOpen = false;
      updatePaneLayout();
    } else {
      let changed = false;
      if (state.dock.savedLeftOpen !== null) {
        state.leftOpen = state.dock.savedLeftOpen;
        state.dock.savedLeftOpen = null;
        changed = true;
      }
      if (state.dock.savedRightOpen !== null) {
        state.rightOpen = state.dock.savedRightOpen;
        state.dock.savedRightOpen = null;
        changed = true;
      }
      if (changed) updatePaneLayout();
    }
  } else {
    state.dock.savedLeftOpen = null;
    state.dock.savedRightOpen = null;
  }
  syncDockUI();
}

function isHudDockOpen(tabKey) {
  const portrait = isPortraitLayoutViewport();
  const slot = portrait && tabKey === 'assets' ? 'rightBottom' : getDockModuleSlot(tabKey);
  if (slot === 'centerTabs') return state.centerDockTab === tabKey;
  if (slot === 'rightBottom') return !state.dock.libraryCollapsed && state.dock.rightTab === tabKey;
  return !state.dock.collapsed && state.dock.leftTab === tabKey;
}

function restoreSavedFullscreenPanes() {
  if (isPortraitLayoutViewport() || isCompactViewport()) {
    state.dock.savedLeftOpen = null;
    state.dock.savedRightOpen = null;
    return;
  }
  let changed = false;
  if (state.dock.savedLeftOpen !== null) {
    state.leftOpen = state.dock.savedLeftOpen;
    state.dock.savedLeftOpen = null;
    changed = true;
  }
  if (state.dock.savedRightOpen !== null) {
    state.rightOpen = state.dock.savedRightOpen;
    state.dock.savedRightOpen = null;
    changed = true;
  }
  if (changed) updatePaneLayout();
}

function getDockAvailability() {
  const inScene = state.centerTab === 'scene3d';
  const animAllowed = inScene || getDockModuleSlot('anim') === 'centerTabs';
  const timelineAllowed = inScene || getDockModuleSlot('timeline') === 'centerTabs';
  return {
    assets: Boolean(state.dock.hasAssets || state.session || state.dock.pinned),
    anim: Boolean(animAllowed && state.dock.hasAnim),
    timeline: Boolean(timelineAllowed && state.dock.hasTimeline),
  };
}

function syncAdaptiveActionSlots() {
  const portrait = isPortraitLayoutViewport();
  const avail = getDockAvailability();
  const leftKeys = getDockKeysInSlot('leftBottom').filter((k) => avail[k]);
  const rightKeys = getDockKeysInSlot('rightBottom').filter((k) => avail[k]);
  const assignments = state.layoutConfig?.assignments || {};
  const treeSlot = assignments.tree || 'leftSide';
  const infoSlot = assignments.info || 'rightTopB';

  const reopenRailLeft = $('hud-reopen-rail-left');
  const reopenRailRight = $('hud-reopen-rail');
  const openLeftBtn = $('btn-adaptive-open-left');
  const openRightBtn = $('btn-adaptive-open-right');
  const showOpenLeft = !portrait && !state.leftOpen;
  const showOpenRight = !portrait && !state.rightOpen;
  if (openLeftBtn) openLeftBtn.hidden = !showOpenLeft;
  if (openRightBtn) openRightBtn.hidden = !showOpenRight;

  const leftRailHasAny = (treeSlot === 'leftSide' && showOpenLeft) || (infoSlot === 'leftSide' && showOpenRight);
  const rightRailHasAny = (treeSlot !== 'leftSide' && showOpenLeft) || (infoSlot !== 'leftSide' && showOpenRight);
  if (reopenRailLeft) reopenRailLeft.hidden = !leftRailHasAny;
  if (reopenRailRight) reopenRailRight.hidden = !rightRailHasAny;

  const leftBottomReopen = $('hud-left-bottom-reopen');
  const rightBottomReopen = $('hud-right-bottom-reopen');
  if (leftBottomReopen) {
    leftBottomReopen.hidden = !(leftKeys.length > 0 && state.dock.collapsed);
  }
  if (rightBottomReopen) {
    rightBottomReopen.hidden = !(!portrait && rightKeys.length > 0 && state.dock.libraryCollapsed);
  }
  const controls = $('hud-slot-center-library')?.parentElement;
  if (controls) controls.hidden = true;
}

function syncDockUI({ preferredTab = null, autoExpand = false } = {}) {
  const dockEl = $('bottom-dock');
  if (!dockEl) return;

  const portrait = isPortraitLayoutViewport();
  const avail = getDockAvailability();
  const rightSlotKeys = portrait ? ['assets'] : getDockKeysInSlot('rightBottom');
  const leftSlotKeys = getDockKeysInSlot('leftBottom');
  const centerSlotKeys = portrait ? [] : getDockKeysInSlot('centerTabs');

  const availRight = rightSlotKeys.filter((k) => avail[k]);
  const availLeft = leftSlotKeys.filter((k) => avail[k]);
  const availCenter = centerSlotKeys.filter((k) => avail[k]);

  if (preferredTab && avail[preferredTab]) {
    state.dock.tab = preferredTab;
    const targetSlot = getDockModuleSlot(preferredTab);
    if (portrait && preferredTab === 'assets') {
      if (autoExpand) state.dock.libraryCollapsed = false;
    } else if (targetSlot === 'centerTabs') {
      if (autoExpand) state.centerDockTab = preferredTab;
    } else if (targetSlot === 'rightBottom') {
      state.dock.rightTab = preferredTab;
      if (autoExpand) state.dock.libraryCollapsed = false;
    } else {
      state.dock.leftTab = preferredTab;
      if (autoExpand) state.dock.collapsed = false;
    }
  }

  if (availRight.length && !availRight.includes(state.dock.rightTab)) {
    state.dock.rightTab = availRight[0];
  }
  if (availLeft.length && !availLeft.includes(state.dock.leftTab)) {
    state.dock.leftTab = availLeft[0];
  }
  if (state.centerDockTab && !availCenter.includes(state.centerDockTab)) {
    state.centerDockTab = null;
  }

  const showRightDock = availRight.length > 0;
  const showLeftDock = availLeft.length > 0;
  const rightExpanded = showRightDock && !state.dock.libraryCollapsed;
  const leftExpanded = showLeftDock && !state.dock.collapsed;

  dockEl.hidden = !showRightDock;
  dockEl.classList.toggle('collapsed', !rightExpanded);
  dockEl.classList.toggle('dock-assets-open', rightExpanded && state.dock.rightTab === 'assets');
  dockEl.classList.toggle('dock-timeline-open', rightExpanded && state.dock.rightTab === 'timeline');
  if (!rightExpanded && state.dock.fullscreen) {
    state.dock.fullscreen = false;
    restoreSavedFullscreenPanes();
  }
  dockEl.classList.toggle('dock-assets-fullscreen', state.dock.fullscreen);
  const notchEl = $('hud-slot-library-notch');
  notchEl?.classList.toggle('has-fullscreen-dock', Boolean(state.dock.fullscreen && portrait && rightExpanded));
  notchEl?.classList.toggle('is-collapsed-dock', Boolean(portrait && !rightExpanded));

  const toolsDock = $('hud-slot-left-bottom');
  if (toolsDock) {
    toolsDock.hidden = !showLeftDock;
    toolsDock.classList.toggle('collapsed', !leftExpanded);
  }
  const toolsToggleBtn = $('btn-tools-dock-toggle');
  if (toolsToggleBtn) {
    const label = leftExpanded ? t('dock.collapse') : t('dock.expand');
    toolsToggleBtn.hidden = !showLeftDock;
    toolsToggleBtn.disabled = !showLeftDock;
    toolsToggleBtn.classList.toggle('collapsed', !leftExpanded);
    toolsToggleBtn.title = label;
    toolsToggleBtn.setAttribute('aria-expanded', String(leftExpanded));
  }
  const toggleBtn = $('btn-dock-toggle');
  if (toggleBtn) {
    const label = rightExpanded ? t('dock.collapse') : t('dock.expand');
    toggleBtn.title = label;
    toggleBtn.setAttribute('aria-expanded', String(rightExpanded));
  }
  const bottomToggleBtn = $('btn-toggle-bottom');
  if (bottomToggleBtn) {
    bottomToggleBtn.setAttribute('aria-pressed', String(rightExpanded || leftExpanded));
  }
  const fullscreenBtn = $('btn-dock-fullscreen');
  if (fullscreenBtn) {
    const canFullscreen = rightExpanded && state.dock.rightTab === 'assets';
    const label = state.dock.fullscreen ? t('dock.exitFullscreen') : t('dock.fullscreen');
    fullscreenBtn.hidden = !canFullscreen;
    fullscreenBtn.title = label;
    fullscreenBtn.setAttribute('aria-label', label);
    fullscreenBtn.setAttribute('aria-pressed', String(state.dock.fullscreen));
    fullscreenBtn.querySelector('use')?.setAttribute('href', state.dock.fullscreen ? '#i-minimize' : '#i-maximize');
  }

  const centerDockView = $('hud-slot-center-dock-view');
  const centerDockActive = Boolean(state.centerDockTab && availCenter.includes(state.centerDockTab));
  if (centerDockView) {
    centerDockView.hidden = !centerDockActive;
  }
  const centerStage = $('center-stage');
  if (centerStage) {
    centerStage.classList.toggle('has-center-dock-pane', centerDockActive);
  }
  document.querySelectorAll('[data-center-tab]').forEach((btn) => {
    const active = !centerDockActive && btn.dataset.centerTab === state.centerTab;
    btn.classList.toggle('active', active);
  });

  workbench.classList.toggle('has-dock', showRightDock);
  workbench.classList.toggle('has-left-dock', showLeftDock);
  workbench.classList.toggle('dock-expanded', rightExpanded);
  workbench.classList.toggle('left-dock-expanded', leftExpanded);

  document.querySelectorAll('[data-dock-tab]').forEach((btn) => {
    const key = btn.dataset.dockTab;
    const enabled = Boolean(avail[key]);
    const slot = portrait && key === 'assets' ? 'rightBottom' : getDockModuleSlot(key);
    let active = false;
    if (enabled) {
      if (slot === 'centerTabs') active = state.centerDockTab === key;
      else if (slot === 'rightBottom') active = rightExpanded && state.dock.rightTab === key;
      else active = leftExpanded && state.dock.leftTab === key;
    }
    btn.disabled = !enabled;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  document.querySelectorAll('[data-dock-pane]').forEach((pane) => {
    const key = pane.dataset.dockPane;
    const enabled = Boolean(avail[key]);
    const slot = portrait && key === 'assets' ? 'rightBottom' : getDockModuleSlot(key);
    let active = false;
    if (enabled) {
      if (slot === 'centerTabs') active = state.centerDockTab === key;
      else if (slot === 'rightBottom') active = rightExpanded && state.dock.rightTab === key;
      else active = leftExpanded && state.dock.leftTab === key;
    }
    pane.hidden = !active;
    pane.classList.toggle('active', active);
  });

  applyModularColumnSizes();
  syncAdaptiveActionSlots();
  if (typeof syncMobileNavActive === 'function') syncMobileNavActive();
  updateCenterSafeInsets();
  window.requestAnimationFrame(updateCenterSafeInsets);
}

async function openDockTab(tabKey, { toggle = false } = {}) {
  const portrait = isPortraitLayoutViewport();
  const slot = portrait && tabKey === 'assets' ? 'rightBottom' : getDockModuleSlot(tabKey);
  state.dock.tab = tabKey;

  if (slot === 'centerTabs') {
    const next = (toggle && state.centerDockTab === tabKey) ? null : tabKey;
    if (state.centerDockTab === 'timeline' && next !== 'timeline') stopActionTimelinePlayback();
    state.centerDockTab = next;
    syncDockUI();
    if (next === 'assets' && state.session) {
      if (!state.assetsImagesLoaded) await ensureUnifiedAssets({ includeImages: true });
      refreshAssetsView();
    } else if (next !== 'assets') {
      cancelAssetPreviews($('img-grid'));
      previewRenderer.cancelPending();
    }
    return;
  }

  if (slot === 'rightBottom') {
    const closing = toggle && !state.dock.libraryCollapsed && state.dock.rightTab === tabKey;
    if (closing) {
      if (tabKey === 'timeline') stopActionTimelinePlayback();
      if (state.dock.fullscreen) setDockFullscreen(false);
      state.dock.libraryCollapsed = true;
    } else {
      if (state.dock.rightTab === 'timeline' && tabKey !== 'timeline') stopActionTimelinePlayback();
      if (tabKey !== 'assets' && state.dock.fullscreen) setDockFullscreen(false);
      state.dock.rightTab = tabKey;
      state.dock.libraryCollapsed = false;
    }
    syncDockUI();
    if (tabKey === 'assets' && !state.dock.libraryCollapsed && state.session) {
      if (!state.assetsImagesLoaded) await ensureUnifiedAssets({ includeImages: true });
      refreshAssetsView();
    } else {
      cancelAssetPreviews($('img-grid'));
      previewRenderer.cancelPending();
    }
    return;
  }

  const closing = toggle && !state.dock.collapsed && state.dock.leftTab === tabKey;
  if (closing) {
    if (tabKey === 'timeline') stopActionTimelinePlayback();
    state.dock.collapsed = true;
  } else {
    if (state.dock.leftTab === 'timeline' && tabKey !== 'timeline') stopActionTimelinePlayback();
    state.dock.leftTab = tabKey;
    state.dock.collapsed = false;
  }
  syncDockUI();
  if (tabKey === 'assets' && !state.dock.collapsed && state.session) {
    if (!state.assetsImagesLoaded) await ensureUnifiedAssets({ includeImages: true });
    refreshAssetsView();
  } else {
    cancelAssetPreviews($('img-grid'));
    previewRenderer.cancelPending();
  }
}

function toggleToolsDock() {
  const avail = getDockAvailability();
  const keys = getDockKeysInSlot('leftBottom').filter((k) => avail[k]);
  if (!keys.length) return;
  if (state.dock.collapsed) {
    if (!keys.includes(state.dock.leftTab)) state.dock.leftTab = keys[0];
    state.dock.collapsed = false;
  } else {
    if (state.dock.leftTab === 'timeline') stopActionTimelinePlayback();
    state.dock.collapsed = true;
  }
  syncDockUI();
}

function syncTexStripUI(count, hasUv = false) {
  const strip = $('tex-strip');
  const countEl = $('tex-count');
  const emptyHint = $('tex-empty-hint');
  const uvControl = $('tex-uv-control');
  const safeCount = Number.isFinite(count) ? Math.max(0, count) : 0;
  if (countEl) countEl.textContent = String(safeCount);
  if (emptyHint) emptyHint.hidden = safeCount > 0;
  if (uvControl) uvControl.hidden = !hasUv;
  if (!strip) return;
  strip.classList.toggle('empty', safeCount === 0);
}

function makeTexturePreview(item) {
  const canvas = document.createElement('canvas');
  canvas.width = item.canvas.width;
  canvas.height = item.canvas.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not create a texture preview canvas.');
  ctx.drawImage(item.canvas, 0, 0);
  if (!state.uvOverlayEnabled || !item.uv?.length) return canvas;
  drawTextureUvOverlay(ctx, item.uv, canvas.width, canvas.height);
  return canvas;
}

function renderTexStrip() {
  const strip = $('tex-strip');
  if (!strip) return;
  const items = state.textureStripItems.map((item) => ({
    ...item,
    canvas: makeTexturePreview(item),
  }));
  strip.replaceChildren();
  const hasUv = items.some(item => item.uv?.length >= 6);
  if (!items.length) {
    syncTexStripUI(0, false);
    return;
  }
  items.forEach((item, index) => {
    const box = document.createElement('button');
    box.type = 'button';
    box.className = 'tex-thumb';
    box.title = `${item.name}${hasUv ? ' · UV0' : ''}`;
    const canvas = document.createElement('canvas');
    canvas.width = item.canvas.width;
    canvas.height = item.canvas.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not create a texture thumbnail canvas.');
    ctx.drawImage(item.canvas, 0, 0);
    const label = document.createElement('span');
    label.textContent = item.name;
    box.append(canvas, label);
    box.addEventListener('click', () => openImageLightbox(item, { list: items, index }));
    strip.appendChild(box);
  });
  syncTexStripUI(items.length, hasUv);
}

const viewport = new RdkViewport3D($('vp-mount'), {
  alphaCanvas: true,
  showGridOnAlpha: true,
  onInteractChange: (active) => previewRenderer.setPaused(active),
  onHudUpdate: ({ backend, selection }) => {
    if (backend) {
      const el = $('hud-renderer');
      el.textContent = `Renderer: ${backend}`;
      el.style.color = backend === 'WebGPU' ? 'var(--warn)' : 'var(--ok)';
    }
    if (selection) {
      $('hud-selection').textContent = selection;
    }
  },
  onTexStrip: (thumbs) => {
    state.textureStripItems = (thumbs || []).map((th) => ({
      name: th.label,
      canvas: th.canvas,
      uv: th.uv,
      meta: state.selectedLabel && state.selectedLabel !== 'scene' ? state.selectedLabel : 'Material',
    }));
    renderTexStrip();
  },
  onAxesUpdate: updateAxesSvg,
  onContextEvent: (kind) => {
    if (kind === 'lost') showBanner(t('view.contextLost'), 'warn');
    else hideBanner();
  },
});

const _hudAnimCache = {
  scrubber: null,
  label: null,
  lastFrame: -1,
  lastMax: -1,
};
const _m3aSelectMap = new Map();

viewport.onAnimTick = (frame, total) => {
  const maxFrame = Math.max(0, total - 1);
  if (_hudAnimCache.lastFrame === frame && _hudAnimCache.lastMax === maxFrame) return;
  _hudAnimCache.lastFrame = frame;
  _hudAnimCache.lastMax = maxFrame;
  const scrubber = _hudAnimCache.scrubber || (_hudAnimCache.scrubber = $('anim-scrubber'));
  const label = _hudAnimCache.label || (_hudAnimCache.label = $('anim-frame-label'));
  const nextVal = String(frame);
  if (scrubber && scrubber.value !== nextVal) scrubber.value = nextVal;
  if (label) label.textContent = `${frame} / ${maxFrame}`;
};
viewport.onMaterialTrackTick = (trackId, frame) => {
  const control = _m3aSelectMap.get(trackId);
  if (!control) return;
  const nextVal = String(frame);
  if (control.value !== nextVal) control.value = nextVal;
};

function applyModularColumnSizes() {
  const cfg = state.layoutConfig || layoutStore.getState();
  const assignments = cfg.assignments;
  const sizes = cfg.sizes;
  const portrait = isPortraitLayoutViewport();
  const avail = getDockAvailability();
  const rightKeys = getDockKeysInSlot('rightBottom').filter((k) => avail[k]);
  const libraryInRightBottom = rightKeys.length > 0;
  const libraryOpen = !state.dock.libraryCollapsed;

  const dims = computeAdaptiveColumnWidths({
    assignments,
    sizes,
    treeOpen: state.leftOpen,
    infoOpen: state.rightOpen,
    libraryInRightBottom,
    libraryOpen,
    viewportWidth: window.innerWidth || 1280,
  });

  workbench.style.setProperty('--mod-left-col-w', `${dims.leftColW}px`);
  workbench.style.setProperty('--mod-right-col-w', `${dims.rightColW}px`);
  workbench.style.setProperty('--mod-tree-w', `${sizes.treeW}px`);
  workbench.style.setProperty('--mod-info-w', `${sizes.infoW}px`);
  workbench.style.setProperty('--mod-left-bottom-h', `${sizes.leftBottomH}px`);
  workbench.style.setProperty('--mod-right-bottom-h', `${sizes.rightBottomH}px`);

  workbench.dataset.leftSideCount = String(dims.leftSideCount);
  workbench.dataset.rightTopCount = String(dims.rightTopCount);
  workbench.dataset.treeSlot = assignments.tree || 'leftSide';
  workbench.dataset.infoSlot = assignments.info || 'rightTopB';

  const leftSideSlot = $('hud-slot-left-side');
  const rightTopA = $('hud-slot-right-top-a');
  const rightTopB = $('hud-slot-right-top-b');
  const splitPair = $('split-right-top');
  const splitCols = $('split-adaptive-cols');
  if (leftSideSlot) leftSideSlot.hidden = portrait || !dims.leftHasAny;
  if (rightTopA) rightTopA.hidden = portrait || !((assignments.tree === 'rightTopA' && state.leftOpen) || (assignments.info === 'rightTopA' && state.rightOpen));
  if (rightTopB) rightTopB.hidden = portrait || !((assignments.tree === 'rightTopB' && state.leftOpen) || (assignments.info === 'rightTopB' && state.rightOpen));
  if (splitPair) splitPair.hidden = portrait || dims.rightTopCount < 2;
  if (splitCols) splitCols.hidden = portrait || !dims.rightHasAny;
}

let _lastPortraitLayout = null;
function updatePaneLayout() {
  const portrait = isPortraitLayoutViewport();
  const orientationChanged = _lastPortraitLayout !== null && _lastPortraitLayout !== portrait;
  _lastPortraitLayout = portrait;
  applyHudLayoutPlacement();
  state.drawerSide = null;
  $('pane-left').classList.remove('drawer-open');
  $('pane-right').classList.remove('drawer-open');
  $('drawer-backdrop').classList.remove('open');
  workbench.classList.toggle('no-left', !state.leftOpen);
  workbench.classList.toggle('no-right', !state.rightOpen);
  workbench.classList.remove('mobile-drawer-open', 'drawer-left-open', 'drawer-right-open');
  $('btn-toggle-left')?.setAttribute('aria-pressed', String(state.leftOpen));
  $('btn-toggle-right')?.setAttribute('aria-pressed', String(state.rightOpen));
  window.dispatchEvent(new CustomEvent('rdk-pg:left-pane-changed', { detail: { open: state.leftOpen } }));
  applyModularColumnSizes();
  syncAdaptiveActionSlots();
  if (orientationChanged) syncDockUI();
  updateCenterSafeInsets();
  window.requestAnimationFrame(updateCenterSafeInsets);
  window.setTimeout(updateCenterSafeInsets, isCompactViewport() ? 260 : 0);
  syncMobileNavActive();
  if (state.centerTab === 'scene3d' && state.sceneMode === '3d') {
    requestAnimationFrame(() => {
      updateCenterSafeInsets();
      viewport.resize();
      viewport.fitCamera();
    });
  }
}

function renderLayoutDockingControls() {
  const container = $('layout-docking-controls');
  if (!container) return;
  const cfg = state.layoutConfig || layoutStore.getState();
  container.replaceChildren();
  const slotMap = new Map(LAYOUT_SLOTS.map((s) => [s.id, s]));

  for (const mod of LAYOUT_MODULES) {
    if (!mod.movable) continue;
    const row = document.createElement('label');
    row.className = 'kv layout-docking-row';
    const label = document.createElement('span');
    label.className = 'k';
    label.textContent = mod.labelKey ? t(mod.labelKey) : mod.label;
    const sel = document.createElement('select');
    sel.className = 'select compact';
    sel.dataset.layoutModuleSelect = mod.id;
    for (const slotId of mod.allowedSlots) {
      const slot = slotMap.get(slotId);
      const opt = document.createElement('option');
      opt.value = slotId;
      opt.textContent = slot?.labelKey ? t(slot.labelKey) : (slot?.label || slotId);
      sel.appendChild(opt);
    }
    sel.value = cfg.assignments[mod.id] || mod.allowedSlots[0];
    sel.addEventListener('change', (e) => {
      layoutStore.moveModule(mod.id, e.target.value);
    });
    row.append(label, sel);
    container.appendChild(row);
  }
}

function applyLayoutStateSnapshot(snap, { update = true } = {}) {
  state.layoutConfig = snap;
  state.layout = snap.mode;
  state.layoutSurface = snap.surface || 'floating';
  document.documentElement.dataset.layout = snap.mode;
  document.documentElement.dataset.layoutSurface = state.layoutSurface;
  const select = $('opt-layout-mode');
  if (select) select.value = snap.mode;
  const surfaceSel = $('opt-layout-surface');
  if (surfaceSel) surfaceSel.value = state.layoutSurface;
  renderLayoutDockingControls();
  if (update) {
    updatePaneLayout();
    syncDockUI();
  }
}

function syncLayoutProfile(layout, { persist = true, update = true } = {}) {
  if (layout === 'standard' || layout === 'adaptive') {
    const snap = layoutStore.setPreset(layout, { shouldPersist: persist });
    applyLayoutStateSnapshot(snap, { update });
    return;
  }
  applyLayoutStateSnapshot(layoutStore.getState(), { update });
}

function applyHudLayoutPlacement() {
  const cfg = state.layoutConfig || layoutStore.getState();
  const assignments = cfg.assignments;
  const portrait = isPortraitLayoutViewport();

  const treeSlot = assignments.tree || 'leftSide';
  const infoSlot = assignments.info || 'rightTopB';

  const map = {
    center: 'main',
    tree: portrait ? 'portraitTools' : treeSlot,
    info: portrait ? 'portraitTools' : infoSlot,
    library: portrait ? 'libraryNotch' : 'rightBottom',
    reopenTree: treeSlot === 'leftSide' ? 'reopenRailLeft' : 'reopenRailRight',
    reopenInfo: infoSlot === 'leftSide' ? 'reopenRailLeft' : 'reopenRailRight',
  };

  for (const dockKey of ['assets', 'anim', 'timeline']) {
    const slot = portrait && dockKey === 'assets'
      ? 'rightBottom'
      : getDockModuleSlot(dockKey);
    const tabMod = DOCK_TAB_MODULE[dockKey];
    const paneMod = DOCK_PANE_MODULE[dockKey];
    if (slot === 'centerTabs') {
      map[tabMod] = 'centerTabs';
      map[paneMod] = 'centerDockView';
    } else if (slot === 'rightBottom') {
      map[tabMod] = 'rightBottomTabs';
      map[paneMod] = 'rightBottomContent';
    } else {
      map[tabMod] = 'leftBottomTabs';
      map[paneMod] = 'leftBottomContent';
    }
  }

  hudLayoutManager.apply(map);
  workbench.classList.add('layout-modular');
  workbench.classList.toggle('layout-adaptive', cfg.mode !== 'standard');
}

function initHudDragAndDrop() {
  let draggedModule = null;
  document.querySelectorAll('[data-hud-drag-module]').forEach((el) => {
    el.addEventListener('dragstart', (e) => {
      const modId = el.dataset.hudDragModule;
      if (!modId || isPortraitLayoutViewport()) {
        e.preventDefault();
        return;
      }
      draggedModule = modId;
      e.dataTransfer?.setData('text/plain', modId);
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
      el.classList.add('hud-dragging');
      const mod = LAYOUT_MODULES.find((m) => m.id === modId);
      document.querySelectorAll('[data-hud-drop-zone]').forEach((zone) => {
        if (mod?.allowedSlots?.includes(zone.dataset.hudDropZone)) {
          zone.classList.add('hud-drop-eligible');
        }
      });
    });
    el.addEventListener('dragend', () => {
      draggedModule = null;
      el.classList.remove('hud-dragging');
      document.querySelectorAll('[data-hud-drop-zone]').forEach((zone) => {
        zone.classList.remove('hud-drop-eligible', 'hud-drop-over');
      });
    });
  });

  document.querySelectorAll('[data-hud-drop-zone]').forEach((zone) => {
    zone.addEventListener('dragover', (e) => {
      const modId = draggedModule;
      const mod = modId ? LAYOUT_MODULES.find((m) => m.id === modId) : null;
      const slotId = zone.dataset.hudDropZone;
      if (!mod?.allowedSlots?.includes(slotId)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      zone.classList.add('hud-drop-over');
    });
    zone.addEventListener('dragleave', (e) => {
      if (!(e.relatedTarget instanceof Node) || !zone.contains(e.relatedTarget)) {
        zone.classList.remove('hud-drop-over');
      }
    });
    zone.addEventListener('drop', (e) => {
      zone.classList.remove('hud-drop-over', 'hud-drop-eligible');
      const modId = draggedModule || e.dataTransfer?.getData('text/plain');
      const slotId = zone.dataset.hudDropZone;
      const mod = modId ? LAYOUT_MODULES.find((m) => m.id === modId) : null;
      if (!mod?.allowedSlots?.includes(slotId)) return;
      e.preventDefault();
      layoutStore.moveModule(modId, slotId);
      const dockKey = MODULE_TO_DOCK_KEY[modId];
      if (dockKey) {
        if (slotId === 'centerTabs') state.centerDockTab = dockKey;
        else if (slotId === 'rightBottom') {
          state.dock.rightTab = dockKey;
          state.dock.libraryCollapsed = false;
        } else if (slotId === 'leftBottom') {
          state.dock.leftTab = dockKey;
          state.dock.collapsed = false;
        }
        syncDockUI();
      }
    });
  });
}

function closeDrawers() {
  if (state.drawerSide === null) return;
  state.drawerSide = null;
  updatePaneLayout();
}

function syncMobileNavActive() {
  document.querySelectorAll('#mobile-nav [data-mobile-action]').forEach((b) => {
    const act = b.dataset.mobileAction;
    const active = act === 'dock-assets'
      ? isHudDockOpen('assets')
      : (act === 'left' ? state.leftOpen : state.rightOpen);
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
}

function initSplitters() {
  const wireModularSplitter = (handleId, getStart, onDrag, onCommit = null) => {
    const h = $(handleId);
    if (!h) return;
    let dragging = false;
    let startX = 0;
    let startVal = 0;
    let lastVal = 0;
    const stop = () => {
      if (!dragging) return;
      dragging = false;
      h.classList.remove('dragging');
      workbench.classList.remove('resizing');
      if (onCommit) onCommit(lastVal);
      updateCenterSafeInsets();
    };
    h.addEventListener('pointerdown', (e) => {
      if (isPortraitLayoutViewport()) return;
      dragging = true;
      startX = e.clientX;
      startVal = getStart();
      lastVal = startVal;
      h.classList.add('dragging');
      workbench.classList.add('resizing');
      h.setPointerCapture(e.pointerId);
    });
    h.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      lastVal = onDrag(startVal, e.clientX - startX);
      updateCenterSafeInsets();
    });
    h.addEventListener('pointerup', stop);
    h.addEventListener('pointercancel', stop);
  };

  // Left-side splitter (resizes whichever module lives in leftSide)
  wireModularSplitter(
    'split-left',
    () => {
      const key = state.layoutConfig?.assignments?.tree === 'leftSide' ? 'treeW' : 'infoW';
      return state.layoutConfig?.sizes?.[key] || 256;
    },
    (startW, dx) => {
      const key = state.layoutConfig?.assignments?.tree === 'leftSide' ? 'treeW' : 'infoW';
      const next = Math.max(190, Math.min(460, Math.round(startW + dx)));
      workbench.style.setProperty(key === 'treeW' ? '--mod-tree-w' : '--mod-info-w', `${next}px`);
      workbench.style.setProperty('--mod-left-col-w', `${next}px`);
      return next;
    },
    (finalW) => {
      const key = state.layoutConfig?.assignments?.tree === 'leftSide' ? 'treeW' : 'infoW';
      layoutStore.setSize(key, finalW, { markCustom: true });
    },
  );

  // Pair splitter between rightTopA and rightTopB
  wireModularSplitter(
    'split-right-top',
    () => state.layoutConfig?.sizes?.treeW || 256,
    (startW, dx) => {
      const next = Math.max(190, Math.min(460, Math.round(startW + dx)));
      layoutStore.setSize('treeW', next, { markCustom: true });
      return next;
    },
  );

  // Main column splitter between center and right column
  wireModularSplitter(
    'split-adaptive-cols',
    () => $('hud-slot-right-column')?.getBoundingClientRect().width || 300,
    (startW, dx) => {
      const cfg = state.layoutConfig || layoutStore.getState();
      const target = Math.max(220, Math.min(Math.floor(window.innerWidth * 0.62), Math.round(startW - dx)));
      const treeInRight = cfg.assignments.tree !== 'leftSide' && state.leftOpen;
      const infoInRight = cfg.assignments.info !== 'leftSide' && state.rightOpen;
      if (treeInRight && infoInRight) {
        const nextInfo = Math.max(220, Math.min(520, target - cfg.sizes.treeW - 6));
        workbench.style.setProperty('--mod-info-w', `${nextInfo}px`);
        workbench.style.setProperty('--mod-right-col-w', `${cfg.sizes.treeW + nextInfo + 6}px`);
        return nextInfo;
      }
      const key = treeInRight && !infoInRight ? 'treeW' : 'infoW';
      const next = Math.max(key === 'treeW' ? 190 : 220, Math.min(key === 'treeW' ? 460 : 520, target));
      workbench.style.setProperty(key === 'treeW' ? '--mod-tree-w' : '--mod-info-w', `${next}px`);
      workbench.style.setProperty('--mod-right-col-w', `${next}px`);
      return next;
    },
    (finalW) => {
      const cfg = state.layoutConfig || layoutStore.getState();
      const treeInRight = cfg.assignments.tree !== 'leftSide' && state.leftOpen;
      const infoInRight = cfg.assignments.info !== 'leftSide' && state.rightOpen;
      const key = treeInRight && !infoInRight ? 'treeW' : 'infoW';
      layoutStore.setSize(key, finalW, { markCustom: true });
    },
  );

  const wireDockResizer = (resizer, sizeKey, startHeight) => {
    if (!resizer) return;
    let dragging = false;
    let startY = 0;
    let startH = 0;
    let lastH = 0;
    const stop = () => {
      if (!dragging) return;
      dragging = false;
      resizer.classList.remove('dragging');
      workbench.classList.remove('resizing');
      if (lastH > 0) layoutStore.setSize(sizeKey, lastH, { markCustom: true });
      updateCenterSafeInsets();
    };
    resizer.addEventListener('pointerdown', (event) => {
      dragging = true;
      startY = event.clientY;
      startH = startHeight();
      lastH = startH;
      resizer.classList.add('dragging');
      workbench.classList.add('resizing');
      resizer.setPointerCapture(event.pointerId);
    });
    resizer.addEventListener('pointermove', (event) => {
      if (!dragging) return;
      const maxH = Math.max(180, Math.floor(window.innerHeight * 0.62));
      const nextH = Math.max(120, Math.min(maxH, Math.round(startH + (startY - event.clientY))));
      lastH = nextH;
      workbench.style.setProperty(
        sizeKey === 'leftBottomH' ? '--mod-left-bottom-h' : '--mod-right-bottom-h',
        `${nextH}px`,
      );
      updateCenterSafeInsets();
    });
    resizer.addEventListener('pointerup', stop);
    resizer.addEventListener('pointercancel', stop);
  };
  wireDockResizer(
    $('dock-resizer'),
    'rightBottomH',
    () => $('hud-slot-right-bottom')?.getBoundingClientRect().height || state.layoutConfig?.sizes?.rightBottomH || 248,
  );
  wireDockResizer(
    $('tools-resizer'),
    'leftBottomH',
    () => $('hud-slot-left-bottom')?.getBoundingClientRect().height || state.layoutConfig?.sizes?.leftBottomH || 204,
  );

  if (typeof ResizeObserver === 'function') {
    const centerEl = workbench?.querySelector('.center');
    const barEl = centerEl?.querySelector('.center-bar');
    const dockEl = $('bottom-dock');
    const leftEl = $('pane-left');
    const rightEl = $('pane-right');
    const obs = new ResizeObserver(() => updateCenterSafeInsets());
    if (centerEl) obs.observe(centerEl);
    if (barEl) obs.observe(barEl);
    if (dockEl) obs.observe(dockEl);
    if (leftEl) obs.observe(leftEl);
    if (rightEl) obs.observe(rightEl);
  }
}

function populatePresetModal() {
  const sel = $('modal-preset');
  sel.innerHTML = '';
  const blank = document.createElement('option'); blank.value = ''; blank.textContent = '— Custom URL —';
  sel.appendChild(blank);
  const experimentalParserIds = new Set(
    (state.compatCatalog?.parsers || []).filter((parser) => parser.experimental).map((parser) => parser.id)
  );
  const presets = state.presets.filter((p) =>
    (state.showExperimentalPlotTools || !p.experimental_ui) &&
    (state.allowExperimentalModules || (!p.experimental && !experimentalParserIds.has(p.parser_id)))
  );
  for (const p of presets) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = `${p.title} (${p.platform})`;
    sel.appendChild(opt);
  }
}

function copyPlainText(text) {
  if (!text) return;
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(
      () => showBanner(t('share.copied'), 'info'),
      () => showBanner(t('share.copyFail'), 'warn')
    );
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try {
    const ok = document.execCommand('copy');
    showBanner(ok ? t('share.copied') : t('share.copyFail'), ok ? 'info' : 'warn');
  } catch {
    showBanner(t('share.copyFail'), 'warn');
  } finally {
    ta.remove();
  }
}

function syncSlideHudKv() {
  const titleEl = $('vp-slide-title');
  const subEl = $('vp-slide-sub');
  const kvEl = $('vp-slide-kv');
  const cfg = state.moduleCtx?.config;
  const hidePlotContext = !state.showExperimentalPlotTools && isPlotModuleContext(state.moduleCtx);
  if (titleEl) {
    titleEl.textContent = state.selectedLabel !== 'scene'
      ? state.selectedLabel
      : (hidePlotContext ? 'RDK.PG' : (cfg?.title || t('view.hudSlideTitle')));
  }
  if (subEl) {
    const s = state.session?.summary;
    subEl.textContent = s
      ? `${hidePlotContext ? 'Transcript' : (s.exe || cfg?.game_id || 'DISC')} · ${viewport.backend || 'WebGL2'}`
      : (hidePlotContext ? 'Transcript compatibility' : (cfg ? `${cfg.game_id} · ${String(cfg.platform || '').toUpperCase()}` : 'RDK.PG 3D'));
  }
  if (kvEl) {
    const rows = state.rootSelectionRows?.length
      ? state.rootSelectionRows.slice(0, 5)
      : (hidePlotContext
        ? [['Renderer', viewport.backend || '—']]
        : [['Renderer', viewport.backend || '—'], ['Module', cfg?.parser_id || '—']]);
    setKv(kvEl, rows);
  }
}

function setHudSlideOpen(open) {
  state.hudSlideOpen = Boolean(open);
  const el = $('vp-slide-hud');
  const btn = $('btn-vp-hud-slide');
  if (el) {
    el.classList.toggle('open', state.hudSlideOpen);
    el.setAttribute('aria-hidden', String(!state.hudSlideOpen));
  }
  if (btn) {
    btn.setAttribute('aria-pressed', String(state.hudSlideOpen));
    btn.classList.toggle('active-action', state.hudSlideOpen);
  }
  if (state.hudSlideOpen) {
    updateCenterSafeInsets();
    syncSlideHudKv();
  }
}

function updateDropBrandingCard() {
  const card = $('drop-branding-card');
  const art = $('drop-branding-art');
  const title = $('drop-branding-title');
  const meta = $('drop-branding-meta');
  const overlay = $('drop-overlay');
  if (!card || !art || !title || !meta || !overlay) return;

  const ctx = state.moduleCtx;
  if (!ctx?.config) {
    card.hidden = true;
    overlay.classList.remove('has-backdrop');
    overlay.style.backgroundImage = '';
    document.documentElement.style.removeProperty('--rdk-header-banner');
    return;
  }

  const cfg = ctx.config;
  if (!state.showExperimentalPlotTools && isPlotModuleContext(ctx)) {
    card.hidden = true;
    overlay.classList.remove('has-backdrop');
    overlay.style.backgroundImage = '';
    document.documentElement.style.removeProperty('--rdk-header-banner');
    return;
  }
  const modMeta = ctx.meta || {};
  card.hidden = false;
  title.textContent = cfg.title || cfg.game_id;
  meta.textContent = [
    String(cfg.platform || '').toUpperCase(),
    cfg.game_id,
    `${ctx.plugin?.id || cfg.parser_id}@${ctx.plugin?.version || modMeta.version || '1.0.0'}`,
  ].filter(Boolean).join(' · ');

  const coverUrl = sanitizeSafeUrl(cfg.cover_url || cfg.icon_url || '', { allowRelative: false });
  art.innerHTML = '';
  const fallbackTxt = String(cfg.platform || 'RDK').toUpperCase().slice(0, 4);
  if (coverUrl) {
    const img = document.createElement('img');
    img.src = coverUrl;
    img.alt = cfg.title || 'Cover';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
      img.remove();
      art.textContent = fallbackTxt;
    });
    art.appendChild(img);
  } else {
    art.textContent = fallbackTxt;
  }

  const backdropUrl = sanitizeBannerCssUrl(cfg.backdrop_url || cfg.cover_url || '', sanitizeSafeUrl);
  if (backdropUrl) {
    overlay.classList.add('has-backdrop');
    overlay.style.backgroundImage = `linear-gradient(180deg, color-mix(in srgb, var(--bg-app) 76%, transparent), color-mix(in srgb, var(--bg-app) 90%, transparent)), url("${backdropUrl}")`;
    document.documentElement.style.setProperty('--rdk-header-banner', `url("${backdropUrl}")`);
  } else {
    overlay.classList.remove('has-backdrop');
    overlay.style.backgroundImage = '';
    document.documentElement.style.removeProperty('--rdk-header-banner');
  }
}

function renderMetaPanel() {
  document.querySelectorAll('[data-meta-subtab]').forEach((b) => {
    const active = b.dataset.metaSubtab === state.metaSubTab;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
  });
  const hidePlotContext = !state.showExperimentalPlotTools && isPlotModuleContext(state.moduleCtx);
  renderMetadataStudio({
    heroEl: $('meta-hero'),
    bodyEl: $('meta-studio-body'),
    activeSubTab: state.metaSubTab,
    moduleCtx: hidePlotContext ? null : state.moduleCtx,
    session: hidePlotContext ? null : state.session,
    unifiedAssets: hidePlotContext ? [] : state.unifiedAssets,
    internalManifest: getInternalManifestSnapshot(),
    t,
    onCopyJson: (text) => copyPlainText(text),
    onDownloadConfig: (cfg) => {
      const fn = sanitizeFilename(`${cfg?.game_id || 'rdk'}-config`, 'json');
      exportJsonFile(cfg, fn);
      showBanner(`${t('export.done')}: ${fn}`, 'info');
    },
    onDownloadBundle: (payload) => {
      const fn = sanitizeFilename(`${state.moduleCtx?.config?.game_id || 'rdk'}-meta-pack`, 'json');
      exportJsonFile(payload, fn);
      showBanner(`${t('export.done')}: ${fn}`, 'info');
    },
    onConnectPreset: () => openCompatModal(false),
  });
}

let runtimeSummarySeq = 0;
let benchMonitor = null;
function formatModelBucketsShort(buckets = []) {
  const active = buckets.filter((b) => b.count > 0);
  if (!active.length) return '0';
  return active.map((b) => {
    const shortName = b.name === 'transformers-cache'
      ? 'onnx'
      : b.name.replace(/^rdk-pg-/, '').replace(/-v\d+$/, '');
    const size = b.bytes > 0 ? ` ${formatBytes(b.bytes)}` : '';
    return `${shortName}: ${b.count}${size}`;
  }).join(' · ');
}

function formatAllBucketsDetail(buckets = []) {
  if (!buckets.length) return '—';
  return buckets.map((b) => {
    const size = b.bytes > 0 ? ` · ${formatBytes(b.bytes)}` : '';
    return `${b.name} (${b.count}${size})`;
  }).join(', ');
}

function ensureRuntimeExtraButtons() {
  const actions = document.querySelector('.runtime-actions');
  if (!actions) return;
  if (!$('btn-refresh-runtime')) {
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'btn compact';
    refreshBtn.id = 'btn-refresh-runtime';
    refreshBtn.addEventListener('click', () => renderRuntimeSummary());
    const purgeModelsBtn = document.createElement('button');
    purgeModelsBtn.type = 'button';
    purgeModelsBtn.className = 'btn compact';
    purgeModelsBtn.id = 'btn-purge-models';
    purgeModelsBtn.addEventListener('click', async () => {
      purgeModelsBtn.disabled = true;
      try {
        const removed = await clearModelCachesOnly();
        renderRuntimeSummary();
        showBanner(`${t('runtime.modelsPurged')} (${removed})`, 'info');
      } finally {
        purgeModelsBtn.disabled = false;
      }
    });
    const exportBenchBtn = document.createElement('button');
    exportBenchBtn.type = 'button';
    exportBenchBtn.className = 'btn compact';
    exportBenchBtn.id = 'btn-runtime-export-bench';
    exportBenchBtn.addEventListener('click', () => { void benchMonitor?.exportSnapshot?.(); });
    actions.append(refreshBtn, purgeModelsBtn, exportBenchBtn);
  }
  const refBtn = $('btn-refresh-runtime');
  if (refBtn) refBtn.textContent = t('runtime.refresh');
  const pmBtn = $('btn-purge-models');
  if (pmBtn) pmBtn.textContent = t('runtime.purgeModels');
  const expBtn = $('btn-runtime-export-bench');
  if (expBtn) {
    expBtn.textContent = t('runtime.exportBench');
    expBtn.hidden = !isBenchEnabled();
  }
}

function renderRuntimeSummary() {
  const el = $('runtime-summary');
  if (!el) return;
  ensureRuntimeExtraButtons();
  const benchOn = isBenchEnabled();
  const snap = getInternalManifestSnapshot();
  const buildHash = snap?.buildHash || '';
  const mp = multiplayer.getState();
  const cfg = state.moduleCtx?.config;
  const projectLabel = cfg?.game_id
    ? `${cfg.game_id}${cfg.version ? ` v${cfg.version}` : ''}${state.videoTranscripts?.size ? ` · ${state.videoTranscripts.size} cc` : ''}`
    : (state.videoTranscripts?.size ? `${state.videoTranscripts.size} cc` : '—');
  const baseRows = [
    [t('runtime.appVersion'), `v${snap?.version || '—'}${buildHash ? ` (${buildHash})` : ''}`],
    [t('runtime.project'), projectLabel],
    [t('runtime.worker'), workerPool.active ? t('runtime.workerOn') : t('runtime.workerOff')],
    [t('runtime.multiplayer'), mp.status === 'offline' ? t('runtime.offline') : `${mp.status} (${mp.peerCount})`],
  ];
  setKv(el, baseRows);

  const token = ++runtimeSummarySeq;
  Promise.all([
    inspectStorageAndCaches(),
    benchOn && benchMonitor?.getSnapshot ? benchMonitor.getSnapshot().catch(() => null) : Promise.resolve(null),
  ]).then(([rep, benchSnap]) => {
    if (token !== runtimeSummarySeq) return;
    const rows = [...baseRows];
    rows.splice(1, 0, [
      t('runtime.network'),
      `${rep.online ? 'Online' : 'Offline'} · ${rep.pwaMode === 'standalone' ? 'PWA' : 'Browser'}`,
    ]);
    const swOutdated = Boolean(buildHash && rep.swVersionHint && rep.swVersionHint !== buildHash);
    const swStateTxt = rep.swState === 'none'
      ? t('runtime.swNone')
      : `${rep.swState === 'waiting' ? 'Waiting' : (rep.swState === 'installing' ? 'Installing' : t('runtime.swActive'))}${rep.swVersionHint ? ` (${rep.swVersionHint})` : ''}${swOutdated ? ` ≠ ${buildHash}` : ''}`;
    rows.push([t('runtime.sw'), swStateTxt]);
    if (rep.cacheSupported) {
      const sizeTag = rep.cacheBytes !== null ? ` · ${formatBytes(rep.cacheBytes)}` : '';
      rows.push([t('runtime.cache'), `${rep.totalCacheEntries} (${rep.shellEntries} shell · ${rep.runtimeEntries} rt · ${rep.modelEntries} mod)${sizeTag}`]);
      rows.push([t('runtime.modelsCache'), formatModelBucketsShort(rep.modelBuckets)]);
    }
    if (rep.usedBytes !== null && rep.quotaBytes) {
      const pTag = rep.persisted ? t('runtime.persisted') : t('runtime.temporary');
      rows.push([t('runtime.quota'), `${formatBytes(rep.usedBytes)} / ${formatBytes(rep.quotaBytes)} (${rep.usagePercent ?? 0}%) · ${pTag}`]);
    }
    if (benchOn) {
      rows.push([t('runtime.swControl'), `${rep.swControlled ? 'Controlled' : 'Uncontrolled'} · ${rep.swState}`]);
      if (rep.cacheSupported) {
        rows.push([t('runtime.cacheBuckets'), formatAllBucketsDetail(rep.cacheBuckets)]);
      }
      if (benchSnap) {
        rows.push([
          t('runtime.benchFrames'),
          `${benchSnap.frames.fps} FPS (${benchSnap.frames.avgMs} ms · p95 ${benchSnap.frames.p95Ms} · LT ${benchSnap.longTaskCount})`,
        ]);
        rows.push([
          t('runtime.benchDom'),
          `${benchSnap.dom.total} (${benchSnap.dom.visible} vis / ${benchSnap.dom.hidden} hid)`,
        ]);
        if (benchSnap.memory) {
          rows.push([t('runtime.benchHeap'), `${benchSnap.memory.usedMB} / ${benchSnap.memory.limitMB} MB`]);
        }
        const rl = benchSnap.resourcesByLayer;
        rows.push([
          t('runtime.benchLayers'),
          `PG ${rl.frontend.count} · MOD ${rl.modules.count} · CFG ${rl.configs.count} · ML ${rl.models.count} · CDN ${rl.cdn.count}`,
        ]);
      }
    }
    setKv(el, rows);
  }).catch(() => {});
}

function syncEditorUI() {
  const caps = editorBridge.getCapabilities();
  const modeEl = $('editor-mode-label');
  if (modeEl) {
    modeEl.textContent = caps.mode === 'read-write' ? t('export.modeReadWrite') : t('export.modeReadOnly');
  }
  const undoBtn = $('btn-editor-undo');
  const redoBtn = $('btn-editor-redo');
  if (undoBtn) undoBtn.disabled = !editorBridge.commands.canUndo;
  if (redoBtn) redoBtn.disabled = !editorBridge.commands.canRedo;
}

let renderedVideoSession = null;
let renderedVideoConfig = null;
let videoViewInitialized = false;

function refreshVideoView({ force = false } = {}) {
  const strList = $('video-str-list');
  const nextSession = state.session;
  const nextConfig = state.moduleCtx?.config || null;
  if (
    !force
    && videoViewInitialized
    && renderedVideoSession === nextSession
    && renderedVideoConfig === nextConfig
    && typeof strList?._cleanup === 'function'
  ) {
    return Promise.resolve();
  }
  renderedVideoSession = nextSession;
  renderedVideoConfig = nextConfig;
  videoViewInitialized = true;
  return renderVideoUiView(
    {
      strList,
      strMeta: $('video-str-meta'),
      bsList: $('video-bs-list'),
      bsMeta: $('video-bs-meta'),
      demoList: $('video-demo-list'),
      demoMeta: $('video-demo-meta'),
    },
    {
      session: nextSession,
      config: nextConfig,
      objectUrls: state.objectUrls,
      t,
      onInspectImage: openImageLightbox,
      workerPool,
      experimentalVideoText: state.experimentalVideoText,
      onSelectMedia: (rows) => {
        state.mediaSelection.video = Array.isArray(rows) ? rows : null;
        if (state.centerTab === 'video') renderSelectionForCurrentTab();
      },
    }
  );
}

function buildCachedVideoTranscriptSession() {
  if (!state.videoTranscripts || !state.videoTranscripts.size) return null;
  const entries = [...state.videoTranscripts.values()];
  const boards = entries.map((item, idx) => ({
    id: item.key,
    sequenceNumber: idx + 1,
    title: item.title || item.videoRef || item.key,
    semanticColor: 'amber',
    transcripts: (item.cues || []).map((c, cIdx) => {
      const trEntry = c.translations?.[`${item.targetLang || 'es'}:${item.engineId}`]
        || c.translations?.[item.targetLang || 'es'];
      const trText = typeof trEntry === 'string' ? trEntry : (trEntry?.text || '');
      const displayText = trText && c.text && trText !== c.text ? `${trText}\n\n*${c.text}*` : (trText || c.text || '');
      const startS = (Math.max(0, c.startMs || 0) / 1000).toFixed(1);
      const endS = (Math.max(0, c.endMs || ((c.startMs || 0) + 2500)) / 1000).toFixed(1);
      const unit = {
        id: c.id || `${item.key}-${cIdx}`,
        orderIndex: cIdx,
        text: displayText,
        timecode: `${startS}s → ${endS}s`,
        startMs: c.startMs || 0,
        endMs: c.endMs || ((c.startMs || 0) + 2500),
        teleprompterSpeedWpm: 140,
      };
      if (c.speaker || c.actor || c.subject) unit.speaker = c.speaker || c.actor || c.subject;
      if (Array.isArray(c.tags) && c.tags.length) unit.tags = [...c.tags];
      if (c.origin || c.source) unit.origin = c.origin || c.source;
      return unit;
    }),
  }));
  return {
    caps: { transcripts: true },
    getWork: () => ({
      title: state.moduleCtx?.config?.title || 'Cached Video Transcripts',
      activeBoardId: boards[0]?.id || '',
      activeThemeId: 'theme',
      sourceKind: 'video-transcript-cache',
    }),
    listBoards: () => boards,
    getBoard: (boardId) => boards.find((x) => x.id === boardId) || null,
    listThemes: () => [],
    listNotes: () => [],
    buildTeleprompterQueue: (boardId) => {
      const b = boards.find((x) => x.id === boardId) || boards[0];
      if (!b) return [];
      return b.transcripts.map((u) => ({
        unitId: u.id,
        text: u.text,
        durationMs: Math.max(1200, (u.endMs - u.startMs) || 2500),
        wpm: u.teleprompterSpeedWpm || 140,
      }));
    },
  };
}

function syncLeftReaderSidebar() {
  const leftPane = $('pane-left');
  if (!leftPane) return;
  let box = $('left-reader-sidebar');
  if (!box) {
    box = document.createElement('div');
    box.id = 'left-reader-sidebar';
    box.className = 'pane-body left-media-body';
    box.hidden = true;
    leftPane.appendChild(box);
  }
  const activeSession = (state.session && (typeof state.session.listBoards === 'function' || state.session.caps?.plotsuite || state.session.caps?.transcripts))
    ? state.session
    : buildCachedVideoTranscriptSession();
  const boards = activeSession?.listBoards?.() || [];
  const activeBoardId = $('reader-container')?.dataset.boardId || boards[0]?.id || '';
  box.replaceChildren();
  const list = document.createElement('div');
  list.className = 'reader-sidebar-list';
  if (!boards.length) {
    const empty = document.createElement('div');
    empty.className = 'hint-note';
    empty.textContent = t('reader.empty');
    list.appendChild(empty);
  } else {
    for (const b of boards) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `reader-sidebar-item${b.id === activeBoardId ? ' active' : ''}`;
      btn.textContent = `#${String(b.sequenceNumber || 1).padStart(2, '0')} · ${b.title} (${(b.transcripts || []).length})`;
      btn.addEventListener('click', () => renderReaderPanel({ initialBoardId: b.id }));
      list.appendChild(btn);
    }
  }
  box.appendChild(list);
}

function renderReaderPanel(options = {}) {
  const host = $('reader-container');
  if (!host) return;
  const sessionForReader = (state.session && (typeof state.session.listBoards === 'function' || state.session.caps?.plotsuite || state.session.caps?.transcripts))
    ? state.session
    : (buildCachedVideoTranscriptSession() || state.session);
  renderTranscriptView(host, {
    session: sessionForReader,
    config: state.moduleCtx?.config || null,
    t,
    initialBoardId: options.initialBoardId || '',
    initialMode: options.initialMode || '',
    showPlotTools: state.showExperimentalPlotTools,
    onSelectBoard: () => syncLeftReaderSidebar(),
    onApplyPlotTheme: (themeDef) => {
      const reg = registerTheme(themeDef);
      syncPaletteOptions();
      const hasLight = Boolean(Object.keys(reg.tokens?.light || {}).length);
      const hasDark = Boolean(Object.keys(reg.tokens?.dark || {}).length);
      applyTone(reg.defaultTone || (hasLight && !hasDark ? 'light' : state.tone));
      applyPalette(reg.id);
    },
    onNotify: (msg, lvl) => showBanner(msg, lvl),
    onPlotEdited: () => {
      ensureUnifiedAssets({ includeImages: false }).then(refreshAssetsView);
    },
  });
  syncLeftReaderSidebar();
}

let brandTitleRailObserver = null;

function syncBrandTitleRail() {
  const rail = $('brand-title-rail');
  const title = $('brand-title');
  if (!rail || !title) return;

  const overflow = Math.max(0, title.scrollWidth - rail.clientWidth);
  const isOverflowing = overflow > 2;
  rail.classList.toggle('is-overflowing', isOverflowing);
  if (isOverflowing) {
    const duration = Math.max(6.5, (overflow * 2) / 34 + 3.2);
    title.style.setProperty('--rail-offset', `-${overflow}px`);
    title.style.setProperty('--rail-duration', `${duration.toFixed(2)}s`);
    rail.title = title.textContent.trim();
  } else {
    title.style.removeProperty('--rail-offset');
    title.style.removeProperty('--rail-duration');
    rail.removeAttribute('title');
  }
}

function initBrandTitleRail() {
  const rail = $('brand-title-rail');
  const title = $('brand-title');
  if (!rail || !title) return;

  if (typeof ResizeObserver !== 'undefined') {
    brandTitleRailObserver = new ResizeObserver(syncBrandTitleRail);
    brandTitleRailObserver.observe(rail);
    brandTitleRailObserver.observe(title);
  } else {
    window.addEventListener('resize', syncBrandTitleRail, { passive: true });
  }
  syncBrandTitleRail();
}

function buildModuleSummaryRows(ctx) {
  if (!state.showExperimentalPlotTools && isPlotModuleContext(ctx)) return [];
  const editionsList = Object.keys(ctx.config.editions || {});
  const regionsList = Object.keys(ctx.config.regions || {});
  const rows = [
    ['Game ID', ctx.config.game_id],
    ['Platform', ctx.config.platform],
    ['Parser', `${ctx.plugin.id}@${ctx.plugin.version || '1.0.0'}`],
    ['Runtime', ctx.runtime],
    ['Role', ctx.plugin?.role === 'plot' || ctx.config.platform === 'plotsuite' ? t('insp.rolePlot') : t('insp.rolePlay')],
    ['Source', ctx.custom ? 'Custom / Local' : 'Remote'],
    [editionsList.length && !regionsList.length ? 'Editions' : 'Regions', (regionsList.length ? regionsList : editionsList).join(', ') || '—'],
  ];
  if (ctx.meta?.version) rows.push(['Version', ctx.meta.version]);
  if (ctx.meta?.developer) rows.push(['Developer', ctx.meta.developer]);
  if (ctx.meta?.publisher) rows.push(['Publisher', ctx.meta.publisher]);
  if (ctx.meta?.engine) rows.push(['Engine', ctx.meta.engine.name || ctx.meta.engine.id]);
  if (!ctx.meta?.developer && !ctx.meta?.publisher && ctx.meta?.author) {
    rows.push(['Author', ctx.meta.author]);
  }
  return rows;
}

async function connectModule({
  configUrl = '',
  configFile = null,
  configObject = null,
  parserUrl = '',
  parserFile = null,
  expectedConfigSha = '',
  expectedParserSha = '',
  parserExperimental = null,
  cacheBust = false,
  skipRefresh = false,
} = {}) {
  const progressId = beginHeaderProgress('cfg.loading');
  try {
    const ctx = await loadCustomModulePair({
      configUrl,
      configFile,
      configObject,
      parserUrl,
      parserFile,
      expectedConfigSha,
      expectedParserSha,
      parsersBaseUrl: state.parsersBaseUrl,
      parserExperimental,
      allowExperimental: areExperimentalModulesEnabled(),
      cacheBust,
    });
    state.moduleCtx = ctx;
    const hidePlotContext = !state.showExperimentalPlotTools && isPlotModuleContext(ctx);
    $('brand-title').textContent = hidePlotContext ? 'RDK.PG' : ctx.config.title;
    syncBrandTitleRail();
    $('drop-subtitle').textContent = getDropSubtitle(ctx);
    const traySubtitle = document.querySelector('.open-disc-tray-sub');
    if (traySubtitle) traySubtitle.textContent = getDropSubtitle(ctx);
    setKv($('settings-summary'), buildModuleSummaryRows(ctx));
    updateDropBrandingCard();
    syncSlideHudKv();
    pipController.syncTitles();
    renderMetaPanel();
    syncPageMeta();
    if (!skipRefresh && state.centerTab === 'video') await refreshVideoView();
    if (!skipRefresh && state.centerTab === 'reader') renderReaderPanel();
    embedBridge?.emit('module-loaded', {
      gameId: ctx.config.game_id,
      title: ctx.config.title,
      parserId: ctx.plugin.id,
      runtime: ctx.runtime,
      custom: Boolean(ctx.custom),
    });
    hideBanner();
    return ctx;
  } catch (err) {
    showBanner(friendlyModuleError(err, 'cfg.loadFailed'), 'error');
    logModuleError('Could not load the selected module.', err);
    embedBridge?.emit('error', { message: err.message });
    return null;
  } finally {
    endHeaderProgress(progressId);
  }
}

function formatAudioTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function reportAudioPlaybackError(error) {
  const message = error?.message || String(error);
  if (audioDeck.activeTrack && $('bso-tray-sub')) {
    $('bso-tray-sub').textContent = `${audioDeck.activeTrack.meta} · ${message}`;
  }
  showBanner(`${t('status.errorPrefix')} ${message}`, 'error');
  syncDeckRowIcons();
  syncBsoUI();
}

function playAudioDeckTrack(el, token = audioDeck.loadToken) {
  playAudioForCurrentLoad(
    el,
    token,
    () => audioDeck.loadToken,
    reportAudioPlaybackError,
  );
}

function applyAudioVolume() {
  const el = $('audio-deck-el');
  const vol = Math.max(0, Math.min(1, Number(state.volume) || 0));
  if (el) {
    el.volume = vol;
    el.muted = Boolean(state.muted);
  }
  const traySlider = $('bso-tray-vol');
  if (traySlider) traySlider.value = String(vol);

  const iconHref = (state.muted || vol === 0) ? '#i-volume-off' : '#i-volume';
  const tUse = $('bso-tray-mute-icon')?.querySelector('use');
  if (tUse) tUse.setAttribute('href', iconHref);

  const muteTitle = state.muted ? t('audio.unmute') : t('audio.mute');
  if ($('bso-tray-mute')) $('bso-tray-mute').title = muteTitle;
}

function syncLoopUI() {
  const el = $('audio-deck-el');
  const mode = AUDIO_LOOP_MODES.includes(state.audioLoopMode) ? state.audioLoopMode : 'off';
  if (el) el.loop = mode === 'one';
  const pressed = mode !== 'off';
  const titleKey = mode === 'one' ? 'audio.loopOne' : mode === 'all' ? 'audio.loopAll' : 'audio.loopOff';
  const titleText = t(titleKey);
  const btn = $('bso-tray-loop');
  if (btn) {
    btn.dataset.loopMode = mode;
    btn.setAttribute('aria-pressed', String(pressed));
    btn.title = titleText;
  }
}

function cycleAudioLoopMode() {
  const idx = AUDIO_LOOP_MODES.indexOf(state.audioLoopMode);
  const next = AUDIO_LOOP_MODES[(idx + 1) % AUDIO_LOOP_MODES.length];
  state.audioLoopMode = next;
  try { localStorage.setItem(AUDIO_LOOP_KEY, next); } catch {}
  syncLoopUI();
}

function renderBsoTrayPlaylist() {
  const listEl = $('bso-tray-tracks');
  const countEl = $('bso-tray-count');
  if (countEl) countEl.textContent = String(audioDeck.tracks.length);
  if (!listEl) return;
  listEl.innerHTML = '';
  const el = $('audio-deck-el');
  const playing = Boolean(el && !el.paused && !el.ended);

  if (!audioDeck.tracks.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state-inline';
    empty.textContent = t('audio.empty');
    listEl.appendChild(empty);
    return;
  }

  for (const tr of audioDeck.tracks) {
    const row = document.createElement('button');
    row.type = 'button';
    const isActive = tr === audioDeck.activeTrack;
    row.className = `track-row${isActive ? ' active' : ''}`;

    const ic = document.createElement('span');
    ic.className = 'track-icon';
    ic.innerHTML = `<svg class="ic"><use href="${isActive && playing ? '#i-pause' : '#i-play'}"/></svg>`;

    const main = document.createElement('span');
    main.className = 'track-main';
    const nm = document.createElement('span');
    nm.className = 'track-name';
    nm.textContent = tr.title;
    const sub = document.createElement('span');
    sub.className = 'track-sub';
    sub.textContent = tr.meta || '';
    main.append(nm, sub);

    const dur = document.createElement('span');
    dur.className = 'track-dur';
    dur.textContent = tr.durationLabel || '0:00';

    row.append(ic, main, dur);
    row.addEventListener('click', () => selectAudioTrack(tr));
    listEl.appendChild(row);
  }
}

const _deckDomCache = {
  audioEl: null,
  curEl: null,
  durEl: null,
  seekEl: null,
  lastCurText: '',
  lastDurText: '',
  lastSeekPct: '',
};

function syncTraySeek(seekEl, currentTime, duration) {
  const percent = duration > 0 ? Math.max(0, Math.min(100, (currentTime / duration) * 100)) : 0;
  const pctStr = percent.toFixed(2);
  if (seekEl === _deckDomCache.seekEl && _deckDomCache.lastSeekPct === pctStr) return;
  if (seekEl === _deckDomCache.seekEl) _deckDomCache.lastSeekPct = pctStr;
  seekEl.value = pctStr;
  seekEl.style.setProperty('--seek-progress', `${pctStr}%`);
}

function syncBsoUI() {
  const el = $('audio-deck-el');
  const playing = Boolean(el && !el.paused && !el.ended);
  const dur = Number.isFinite(el?.duration) ? el.duration : 0;
  const cur = Number.isFinite(el?.currentTime) ? el.currentTime : 0;
  const hasTrack = Boolean(audioDeck.activeTrack);
  const hasMany = audioDeck.tracks.length > 1;
  const curIdx = hasTrack ? audioDeck.tracks.indexOf(audioDeck.activeTrack) : -1;

  $('btn-bso-tray')?.classList.toggle('playing', playing);
  $('bso-top-eq')?.classList.toggle('playing', playing);
  $('bso-tray-eq')?.classList.toggle('playing', playing);

  if ($('bso-tray-index')) {
    $('bso-tray-index').textContent = curIdx >= 0 ? `#${curIdx + 1}/${audioDeck.tracks.length}` : '';
  }
  if ($('bso-tray-track')) {
    $('bso-tray-track').textContent = audioDeck.activeTrack?.title || t('audio.selectTrack');
  }
  if ($('bso-tray-sub')) {
    const hidePlotContext = !state.showExperimentalPlotTools && isPlotModuleContext(state.moduleCtx);
    $('bso-tray-sub').textContent = audioDeck.activeTrack?.meta || (hidePlotContext ? 'RDK.PG' : state.moduleCtx?.config?.title) || '—';
  }
  if ($('bso-tray-cur')) $('bso-tray-cur').textContent = formatAudioTime(cur);
  if ($('bso-tray-dur')) $('bso-tray-dur').textContent = formatAudioTime(dur);

  const seekEl = $('bso-tray-seek');
  if (seekEl && !audioDeck.seeking) {
    seekEl.disabled = !hasTrack || dur <= 0;
    syncTraySeek(seekEl, cur, dur);
  }

  const playUse = $('bso-tray-play-icon')?.querySelector('use');
  if (playUse) playUse.setAttribute('href', playing ? '#i-pause' : '#i-play');
  if ($('bso-tray-play')) {
    $('bso-tray-play').disabled = !hasTrack || !el?.src;
    $('bso-tray-play').title = playing ? t('audio.pause') : t('audio.play');
  }
  if ($('bso-tray-prev')) $('bso-tray-prev').disabled = !hasMany;
  if ($('bso-tray-next')) $('bso-tray-next').disabled = !hasMany;
  if ($('bso-tray-download')) $('bso-tray-download').disabled = !hasTrack || !audioDeck.activeTrack?.url;
  syncLoopUI();

  trayWave.setPlaying(playing);
  applyAudioVolume();
  renderBsoTrayPlaylist();
  syncAudioStage();
}

function syncAudioStage() {
  const titleEl = $('audio-stage-title');
  const metaEl = $('audio-stage-meta');
  const track = audioDeck.activeTrack;
  if (titleEl) titleEl.textContent = track?.title || t('audio.selectTrack');
  if (metaEl) {
    metaEl.textContent = track
      ? [track.meta, track.durationLabel].filter(Boolean).join(' · ') || '—'
      : '—';
  }
}

function syncLeftPaneContext(tab = state.centerTab) {
  const isVideo = tab === 'video';
  const isAudio = tab === 'audio';
  const isReader = tab === 'reader';
  const hierEl = $('left-hierarchy');
  const audioEl = $('left-audio-sidebar');
  const videoEl = $('left-video-sidebar');
  const readerEl = $('left-reader-sidebar');
  const videoInStage = videoEl?.parentElement?.id === 'video-media-stage';
  if (hierEl) hierEl.hidden = isVideo || isAudio || isReader;
  if (audioEl) audioEl.hidden = !isAudio;
  if (videoEl) videoEl.hidden = videoInStage ? false : !isVideo;
  if (isReader) syncLeftReaderSidebar();
  const activeReaderEl = $('left-reader-sidebar') || readerEl;
  if (activeReaderEl) activeReaderEl.hidden = !isReader;
  const titleEl = document.querySelector('#pane-left .pane-tabs-title');
  if (titleEl) {
    const key = isVideo ? 'tab.video' : (isAudio ? 'tab.audio' : (isReader ? 'tab.reader' : 'nav.hierarchy'));
    titleEl.dataset.i18n = key;
    titleEl.textContent = t(key);
  }
}

function renderSelectionForCurrentTab() {
  const box = $('insp-selection');
  if (!box) return;
  if (state.centerTab === 'video' && state.mediaSelection.video?.length) {
    setKv(box, state.mediaSelection.video);
    return;
  }
  if (state.centerTab === 'audio' && state.mediaSelection.audio?.length) {
    setKv(box, state.mediaSelection.audio);
    return;
  }
  syncSelectionInspector();
}

function setBsoTrayOpen(open) {
  state.bsoTrayOpen = Boolean(open);
  if (state.bsoTrayOpen && state.openDiscTrayOpen) {
    setOpenDiscTrayOpen(false);
  }
  const tray = $('bso-hud-tray');
  const btn = $('btn-bso-tray');
  if (tray) {
    tray.classList.toggle('open', state.bsoTrayOpen);
    tray.setAttribute('aria-hidden', String(!state.bsoTrayOpen));
  }
  if (btn) btn.setAttribute('aria-expanded', String(state.bsoTrayOpen));
  if (state.bsoTrayOpen) {
    syncBsoUI();
    requestAnimationFrame(() => {
      const el = $('audio-deck-el');
      if (!el || el.paused || el.ended) trayWave.drawStatic();
    });
  }
}

function setOpenDiscTrayOpen(open) {
  state.openDiscTrayOpen = Boolean(open);
  if (state.openDiscTrayOpen && state.bsoTrayOpen) {
    setBsoTrayOpen(false);
  }
  const overlay = $('drop-overlay');
  const btn = $('btn-open-disc');
  if (overlay) {
    overlay.classList.toggle('hidden', !state.openDiscTrayOpen);
    overlay.setAttribute('aria-hidden', String(!state.openDiscTrayOpen));
  }
  if (btn) btn.setAttribute('aria-expanded', String(state.openDiscTrayOpen));
  if (state.openDiscTrayOpen) {
    requestAnimationFrame(() => $('drop-url-input')?.focus());
  }
}

function stripWrappingQuotes(raw) {
  return String(raw || '').trim().replace(/^["']+|["']+$/g, '').trim();
}

function isOsFilesystemPath(raw) {
  const s = stripWrappingQuotes(raw);
  if (!s) return false;
  if (/^file:/i.test(s)) return true;
  if (/^[a-zA-Z]:(?:[\\/]|$)/.test(s)) return true;
  if (/^\\\\/.test(s)) return true;
  if (/^~([\\/]|$)/.test(s)) return true;
  if (!/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(s)) {
    if (s.includes('\\')) return true;
    if (/^\/(Users|home|mnt|Volumes|sdcard|var|tmp|opt|etc|usr|root|storage\/emulated)(\/|$)/i.test(s)) {
      return true;
    }
  }
  return false;
}

function syncDiscPathInputs(rawValue) {
  const value = String(rawValue ?? '');
  const hasText = value.trim().length > 0;
  for (const id of ['drop-url-input', 'tray-url-input']) {
    const el = $(id);
    if (el && el.value !== value) el.value = value;
  }
  for (const id of ['btn-drop-url-clear', 'btn-drop-url-go', 'btn-tray-url-clear', 'btn-tray-url-go']) {
    const el = $(id);
    if (el) el.hidden = !hasText;
  }
  for (const id of ['btn-drop-choose', 'btn-tray-choose']) {
    const el = $(id);
    if (el) el.classList.toggle('is-secondary', hasText);
  }
}

async function mountDiscPath(rawInput) {
  const trimmed = stripWrappingQuotes(rawInput);
  if (!trimmed) {
    (state.openDiscTrayOpen ? $('tray-url-input') : $('drop-url-input'))?.focus();
    return false;
  }
  if (isOsFilesystemPath(trimmed)) {
    showBanner(t('drop.localPathBlocked'), 'warn');
    return false;
  }
  if (!isSafeHttpUrl(trimmed)) {
    showBanner(t('drop.localPathBlocked'), 'warn');
    return false;
  }
  const resolvedUrl = new URL(trimmed, window.location.href).href;
  const goButtons = ['btn-drop-url-go', 'btn-tray-url-go'].map((id) => $(id)).filter(Boolean);
  goButtons.forEach((b) => { b.disabled = true; });
  const progressId = beginHeaderProgress('progress.loadingRemote', resolvedUrl);
  try {
    const remoteFile = await HttpRangeFile.open(resolvedUrl);
    await mountDiscFile(remoteFile);
    syncDiscPathInputs(resolvedUrl);
    setOpenDiscTrayOpen(false);
    embedBridge?.emit('disc-loaded', {
      file: remoteFile.name,
      size: remoteFile.size,
      ranged: Boolean(remoteFile.isHttpRange),
    });
    return Boolean(state.session);
  } catch (err) {
    const msg = err?.rdkCode === 'gdrive-blocked'
      ? t('drop.gdriveBlocked')
      : err?.rdkCode === 'cors-network'
        ? t('drop.corsBlocked')
        : t('drop.remoteOpenFailed');
    showBanner(msg, err?.rdkCode === 'gdrive-blocked' ? 'warn' : 'error');
    embedBridge?.emit('error', { message: err.message, code: err?.rdkCode || '' });
    return false;
  } finally {
    goButtons.forEach((b) => { b.disabled = false; });
    endHeaderProgress(progressId);
  }
}

function syncDeckRowIcons() {
  const el = $('audio-deck-el');
  const playing = Boolean(el && !el.paused && !el.ended);
  for (const tr of audioDeck.tracks) {
    if (!tr.rowEl) continue;
    const isActive = tr === audioDeck.activeTrack;
    tr.rowEl.classList.toggle('active', isActive);
    const use = tr.rowEl.querySelector('.track-icon use');
    if (use) use.setAttribute('href', (isActive && playing) ? '#i-pause' : '#i-play');
  }
  syncBsoUI();
}

function syncDeckTime() {
  const el = _deckDomCache.audioEl || (_deckDomCache.audioEl = $('audio-deck-el'));
  const dur = Number.isFinite(el?.duration) ? el.duration : 0;
  const cur = Number.isFinite(el?.currentTime) ? el.currentTime : 0;
  const curEl = _deckDomCache.curEl || (_deckDomCache.curEl = $('bso-tray-cur'));
  const durEl = _deckDomCache.durEl || (_deckDomCache.durEl = $('bso-tray-dur'));
  const seekEl = _deckDomCache.seekEl || (_deckDomCache.seekEl = $('bso-tray-seek'));
  const nextCur = formatAudioTime(cur);
  const nextDur = formatAudioTime(dur);
  if (curEl && _deckDomCache.lastCurText !== nextCur) {
    _deckDomCache.lastCurText = nextCur;
    curEl.textContent = nextCur;
  }
  if (durEl && _deckDomCache.lastDurText !== nextDur) {
    _deckDomCache.lastDurText = nextDur;
    durEl.textContent = nextDur;
  }
  if (seekEl && !audioDeck.seeking) {
    syncTraySeek(seekEl, cur, dur);
  }
}

function startDeckTicker() {
  if (audioDeck.rafId) return;
  const tick = () => {
    const el = $('audio-deck-el');
    if (!el || el.paused || el.ended) {
      audioDeck.rafId = 0;
      syncDeckTime();
      syncDeckRowIcons();
      return;
    }
    syncDeckTime();
    audioDeck.rafId = requestAnimationFrame(tick);
  };
  audioDeck.rafId = requestAnimationFrame(tick);
}

function registerAudioTrack(track) {
  if (!track || audioDeck.tracks.some(x => x.id === track.id)) return;
  audioDeck.tracks.push(track);
  syncBsoUI();
}

function resetAudioDeck() {
  audioDeck.loadToken++;
  audioDeck.loadedToken = null;
  if (audioDeck.rafId) {
    cancelAnimationFrame(audioDeck.rafId);
    audioDeck.rafId = 0;
  }
  const el = $('audio-deck-el');
  if (el) {
    el.pause();
    el.removeAttribute('src');
    el.load();
  }
  audioDeck.tracks = [];
  audioDeck.activeTrack = null;
  state.mediaSelection.audio = null;
  if ($('bso-tray-download')) $('bso-tray-download').disabled = true;
  syncDeckRowIcons();
  syncDeckTime();
  syncAudioStage();
}

async function selectAudioTrack(track) {
  if (!track) return;
  const el = $('audio-deck-el');
  if (audioDeck.activeTrack === track && track.url && el.src === track.url) {
    if (el.ended) el.currentTime = 0;
    if (el.paused) playAudioDeckTrack(el);
    else el.pause();
    return;
  }
  if (audioDeck.activeTrack === track && !track.url && track.loadingPromise) return;

  const token = ++audioDeck.loadToken;
  audioDeck.activeTrack = track;
  state.mediaSelection.audio = [
    ['Type', 'Audio Track'],
    ['Name', track.title || track.id || '—'],
    ['Format', track.meta || '—'],
    ['Duration', track.durationLabel || '—'],
  ];
  if ($('bso-tray-download')) $('bso-tray-download').disabled = true;
  syncDeckRowIcons();
  if (state.centerTab === 'audio') renderSelectionForCurrentTab();
  if ($('bso-tray-sub')) {
    $('bso-tray-sub').textContent = `${track.meta} · ${track.durationLabel} · ...`;
  }

  try {
    await track.ensureLoaded();
    if (token !== audioDeck.loadToken) return;
    el.src = track.url;
    audioDeck.loadedToken = token;
    syncPageMeta(track.title, 'audio');
    applyAudioVolume();
    syncBsoUI();
    playAudioDeckTrack(el, token);
  } catch (err) {
    if (token !== audioDeck.loadToken) return;
    syncDeckRowIcons();
    if ($('bso-tray-sub')) {
      $('bso-tray-sub').textContent = err.message || 'Error';
    }
  }
}

function stepAudioTrack(delta) {
  if (!audioDeck.tracks.length) return;
  const curIdx = audioDeck.tracks.indexOf(audioDeck.activeTrack);
  const nextIdx = curIdx < 0 ? 0 : (curIdx + delta + audioDeck.tracks.length) % audioDeck.tracks.length;
  const next = audioDeck.tracks[nextIdx];
  next.rowEl?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  selectAudioTrack(next);
}

function clearObjectUrls() {
  resetAudioDeck();
  for (const u of state.objectUrls) URL.revokeObjectURL(u);
  state.objectUrls = [];
}

function isDevDiagEnabled() {
  return localStorage.getItem('rdk.pg.devDiag') === '1';
}

function areExperimentalModulesEnabled() {
  return localStorage.getItem(EXPERIMENTAL_MODULES_KEY) === '1';
}

function friendlyModuleError(error, fallbackKey) {
  const message = String(error?.message || '');
  if (/sha-256 integrity verification failed/i.test(message)) return t('cfg.catalogMismatch');
  if (/marked experimental|experimental modules and configs/i.test(message)) return t('cfg.experimentalBlocked');
  if (/no config registered|no plotsuite config registered/i.test(message)) return t('drop.noCompatibleProfile');
  if (/could not detect a ps1 boot exe/i.test(message)) return t('drop.unknownFile');
  if (/no tested config revision|incompatible.*version|version mismatch/i.test(message)) return t('cfg.profileIncompatible');
  if (/cors\/network|timed out|http \d{3}|fetching/i.test(message)) return t('cfg.catalogUnavailable');
  return t(fallbackKey);
}

function logModuleError(context, error) {
  if (isDevDiagEnabled()) console.error(`[RDK.PG] ${context}`, error);
}

function applyDevDiagVisibility(show) {
  const visible = Boolean(show);
  if ($('btn-open-module')) $('btn-open-module').hidden = !visible;
  if ($('tab-btn-meta')) $('tab-btn-meta').hidden = !visible;
  if ($('hud-btn-meta')) $('hud-btn-meta').hidden = !visible;
  if (!visible) {
    $('module-modal')?.classList.remove('open');
    if (state.centerTab === 'meta') {
      switchCenterTab('scene3d');
    }
  }
}

async function mountDiscFile(file) {
  const plotSuiteFile = isPlotSuiteFile(file);
  if (!state.configsIndexUrl && !plotSuiteFile) {
    try {
      const catalog = await loadPresetsCatalog('./presets.json');
      state.presets = catalog.presets;
      state.configsIndexUrl = catalog.configsIndexUrl;
      state.parsersBaseUrl = catalog.parsersBaseUrl;
    } catch {}
  }
  const forceSelectedParser = shouldTrySelectedParserForDisc(
    file,
    state.moduleCtx,
    state.tryUncataloguedDisc,
  );
  let shouldResolveForCurrentContext = Boolean(
    !forceSelectedParser
    && ((!state.showExperimentalPlotTools && isPlotModuleContext(state.moduleCtx) && isDiscImageFile(file))
      || (plotSuiteFile && !isPlotModuleContext(state.moduleCtx))
      || !state.moduleCtx
      || !state.moduleCtx.plugin.canMount(file, state.moduleCtx.config))
  );
  let cachedResolved = null;
  if (!shouldResolveForCurrentContext && isDiscImageFile(file) && state.configsIndexUrl && state.moduleCtx?.config) {
    try {
      const resolved = await autoResolveModuleForDisc(file, state.configsIndexUrl, state.parsersBaseUrl, {
        cacheBust: false,
        allowExperimental: areExperimentalModulesEnabled(),
      });
      cachedResolved = resolved;
      if (resolvedDiscHasDifferentGame(resolved, state.moduleCtx.config.game_id)) {
        shouldResolveForCurrentContext = true;
      }
    } catch {}
  }
  if (!state.moduleCtx || shouldResolveForCurrentContext) {
    if (state.configsIndexUrl || plotSuiteFile) {
      let resolved = cachedResolved;
      const progressId = beginHeaderProgress('progress.resolveModule', file.name);
      try {
        if (!resolved || !resolvedDiscHasDifferentGame(resolved, state.moduleCtx?.config?.game_id)) {
          resolved = await autoResolveModuleForDisc(file, state.configsIndexUrl, state.parsersBaseUrl, {
            cacheBust: true,
            allowExperimental: areExperimentalModulesEnabled(),
          });
        }
        $('modal-config-url').value = resolved.configUrl || '';
        $('modal-parser-url').value = resolved.parserUrl;
      } catch (err) {
        showBanner(friendlyModuleError(err, 'drop.autoResolveFailed'), 'warn');
        logModuleError('Could not resolve a compatible profile for the selected file.', err);
        if (isDevDiagEnabled()) $('module-modal').classList.add('open');
        return;
      } finally {
        endHeaderProgress(progressId);
      }
      const connected = await connectModule({
        configUrl: resolved.configUrl,
        configObject: resolved.configObject || null,
        parserUrl: resolved.parserUrl,
        expectedConfigSha: resolved.expectedConfigSha || '',
        expectedParserSha: resolved.expectedParserSha || '',
        parserExperimental: resolved.parserExperimental ?? null,
        cacheBust: true,
        skipRefresh: true,
      });
      if (!connected) return;
    }
    if (!state.moduleCtx || (shouldResolveForCurrentContext && !state.moduleCtx.plugin.canMount(file, state.moduleCtx.config))) {
      showBanner(t('drop.needModule'), 'warn');
      if (isDevDiagEnabled()) $('module-modal').classList.add('open');
      return;
    }
  }
  const { plugin, config } = state.moduleCtx;
  const forceCurrentParser = shouldTrySelectedParserForDisc(
    file,
    state.moduleCtx,
    state.tryUncataloguedDisc,
  );
  if (!forceCurrentParser && !plugin.canMount(file, config)) {
    showBanner(t('drop.fileDoesNotMatch'), 'warn');
    return;
  }
  const mountToken = ++state.mountToken;
  const prevSession = state.session;
  state.session = null;
  if (prevSession) {
    try { prevSession.dispose?.(); } catch {}
    try { prevSession.raw?.dispose?.(); } catch {}
  }
  clearObjectUrls();
  previewRenderer.clearCache();
  viewport.clear();
  if ($('img-grid')) $('img-grid').innerHTML = '';
  if ($('sfx-list')) $('sfx-list').innerHTML = '';
  if ($('sfx-count')) $('sfx-count').textContent = '0';
  if ($('xa-list')) $('xa-list').innerHTML = '';
  const prevStrList = $('video-str-list');
  if (typeof prevStrList?._cleanup === 'function') {
    try { prevStrList._cleanup(); } catch {}
    prevStrList._cleanup = null;
  }
  renderedVideoSession = null;
  renderedVideoConfig = null;
  videoViewInitialized = false;
  if (prevStrList) prevStrList.innerHTML = '';
  const videoStage = $('video-media-stage');
  if (videoStage) {
    const hostedVideoSidebar = videoStage.querySelector('#left-video-sidebar');
    if (hostedVideoSidebar) {
      const anchor = $('left-audio-sidebar') || $('left-hierarchy');
      const leftPane = $('pane-left');
      if (anchor?.parentElement) anchor.after(hostedVideoSidebar);
      else if (leftPane) leftPane.appendChild(hostedVideoSidebar);
      hostedVideoSidebar.hidden = state.centerTab !== 'video';
    }
    if (document.fullscreenElement === videoStage && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
    videoStage.classList.remove('has-media-deck', 'is-fullscreen-layout', 'playlist-hidden');
    videoStage.replaceChildren();
  }
  state.mediaSelection = { video: null, audio: null };
  state.videoTranscripts?.clear?.();
  syncLeftReaderSidebar();
  if ($('video-bs-list')) $('video-bs-list').innerHTML = '';
  if ($('video-demo-list')) $('video-demo-list').innerHTML = '';
  syncAudioStage();
  state.remoteFileUrl = file?.isHttpRange ? (file.url || '') : '';
  state.cachedImages = null;
  state.unifiedAssets = [];
  state.assetSources = ['Resources'];
  state.assetSource = 'all';
  state.collapsedLibSources.clear();
  state.assetsImagesLoaded = false;
  state.selectedNodeId = null;
  state.collapsedNodeIds.clear();
  state.activeHierNodes = [];
  const progressId = beginHeaderProgress('status.mounting', file.name);
  try {
    const rawSession = await plugin.mount(file, config);
    if (mountToken !== state.mountToken) {
      try { rawSession?.dispose?.(); } catch {}
      return;
    }
    const session = adaptSession(trackParserSession(rawSession), config, rawSession);
    state.session = session;
    workerPool.setCodecModuleUrl(session?.workerCodecsUrl || null);
    editorBridge.attachSession(session, config);
    syncEditorUI();
    viewport.setSession(session, config);
    $('drop-overlay').classList.add('hidden');
    setOpenDiscTrayOpen(false);
    renderSessionInspector(session);
    renderMetaPanel();
    syncSlideHudKv();
    pipController.syncTitles();
    state.dock.hasAssets = true;
    await ensureUnifiedAssets({ includeImages: isHudDockOpen('assets') });
    if (mountToken !== state.mountToken) return;
    refreshAssetsView();
    renderMetaPanel();
    syncDockUI();
    if (session.listSfxBanks) {
      const banks = (await session.listSfxBanks()) || [];
      if (mountToken !== state.mountToken) return;
      renderSfxBanks($('sfx-list'), $('sfx-count'), session, banks, state.objectUrls, workerPool, {
        onSelectTrack: selectAudioTrack,
        registerTrack: registerAudioTrack,
      });
      syncBsoUI();
    }
    if ($('xa-list')) $('xa-list').innerHTML = '';
    if (state.centerTab === 'video') {
      await refreshVideoView({ force: true });
      if (mountToken !== state.mountToken) return;
    }
    renderReaderPanel();
    const firstS3DEntry = (session.listS3D ? session.listS3D()[0] : null)
      || (session.listPackedS3D ? session.listPackedS3D()[0]?.id : null);
    if (firstS3DEntry) {
      await selectS3D(firstS3DEntry);
      if (mountToken !== state.mountToken) return;
    } else {
      renderHierarchy([]);
      if (session.caps?.plotsuite && state.centerTab !== 'reader') {
        await switchCenterTab('reader');
      }
    }
    hideBanner();
  } catch (err) {
    if (mountToken !== state.mountToken) return;
    showBanner(t('drop.mountFailed'), 'error');
    logModuleError('Could not open the selected file.', err);
  } finally {
    endHeaderProgress(progressId);
  }
}

function applyAssetControlsUI() {
  const grid = $('img-grid');
  if (grid) grid.style.setProperty('--asset-size', `${state.assetDensity}px`);
  const slider = $('asset-density');
  if (slider) slider.value = String(state.assetDensity);
  document.querySelectorAll('[data-asset-view]').forEach((b) => {
    b.classList.toggle('active', b.dataset.assetView === state.assetView);
  });
  document.querySelectorAll('[data-asset-filter]').forEach((b) => {
    b.classList.toggle('active', b.dataset.assetFilter === state.assetFilter);
  });
}

async function ensureUnifiedAssets({ includeImages = false } = {}) {
  const targetSession = state.session;
  const mountToken = state.mountToken;
  if (!targetSession) {
    state.unifiedAssets = [];
    state.assetSources = ['Resources'];
    state.assetsImagesLoaded = false;
    return;
  }
  const progressId = beginHeaderProgress('progress.syncAssets');
  try {
    const shouldLoadImages = includeImages && !state.assetsImagesLoaded;
    const cachedImgs = shouldLoadImages ? null : (state.cachedImages || []);
    const catalog = await buildUnifiedAssetCatalog(targetSession, cachedImgs);
    if (mountToken !== state.mountToken || targetSession !== state.session) return;
    state.unifiedAssets = catalog.assets;
    state.assetSources = catalog.sources.length ? catalog.sources : ['Resources'];
    if (shouldLoadImages) {
      state.cachedImages = catalog.images;
      state.assetsImagesLoaded = true;
    }
  } finally {
    endHeaderProgress(progressId);
  }
}

function renderAssetsLibraryTree() {
  const treeEl = $('assets-library-tree');
  const totalEl = $('assets-library-total');
  const allAssets = state.unifiedAssets || [];
  const sources = state.assetSources?.length ? state.assetSources : ['Resources'];
  if (totalEl) totalEl.textContent = String(sources.length);
  if (!treeEl) return;
  treeEl.innerHTML = '';

  const activeSource = sources.includes(state.assetSource) ? state.assetSource : 'all';
  const frag = document.createDocumentFragment();

  const selectLibraryNode = async (src, kind) => {
    state.assetSource = src;
    state.assetFilter = kind;
    if ((kind === 'all' || kind === 'image') && state.session && !state.assetsImagesLoaded) {
      await ensureUnifiedAssets({ includeImages: true });
    }
    refreshAssetsView();
  };

  if (sources.length > 1) {
    const rootRow = document.createElement('div');
    rootRow.className = `lib-row${activeSource === 'all' && state.assetFilter === 'all' ? ' active' : ''}`;
    rootRow.style.setProperty('--lib-depth', '0');
    const leafToggle = document.createElement('span');
    leafToggle.className = 'lib-toggle leaf';
    const rootBtn = document.createElement('button');
    rootBtn.type = 'button';
    rootBtn.className = 'lib-btn';
    rootBtn.innerHTML = `<span class="lib-btn-main"><svg class="ic"><use href="#i-layers"/></svg><span class="lib-name"></span></span><span class="tree-meta">${allAssets.length}</span>`;
    rootBtn.querySelector('.lib-name').textContent = t('assets.allContainers');
    rootBtn.addEventListener('click', () => selectLibraryNode('all', 'all'));
    rootRow.append(leafToggle, rootBtn);
    frag.appendChild(rootRow);
  }

  const kindDefs = [
    { kind: 'model3d', labelKey: 'assets.models', icon: '#i-box' },
    { kind: 'anim3d', labelKey: 'assets.anim', icon: '#i-play' },
    { kind: 'level', labelKey: 'assets.levels', icon: '#i-layers' },
    { kind: 'image', labelKey: 'assets.images', icon: '#i-image' },
    { kind: 'ui', labelKey: 'assets.ui', icon: '#i-image' },
    { kind: 'video', labelKey: 'assets.video', icon: '#i-video' },
    { kind: 'script', labelKey: 'assets.scripts', icon: '#i-code' },
    { kind: 'audio', labelKey: 'assets.audio', icon: '#i-audio' },
    { kind: 'transcript', labelKey: 'assets.transcripts', icon: '#i-book' },
    { kind: 'note', labelKey: 'assets.notes', icon: '#i-list' },
  ];

  for (const src of sources) {
    const srcItems = allAssets.filter((a) => (a.source || 'Resources') === src);
    const isCollapsed = state.collapsedLibSources.has(src);
    const isSingleSrcAll = sources.length === 1 && activeSource === 'all';
    const isSrcSelected = activeSource === src || isSingleSrcAll;

    const containerRow = document.createElement('div');
    const highlightContainer = isSrcSelected && state.assetFilter === 'all';
    containerRow.className = `lib-row${highlightContainer ? ' active' : ''}`;
    containerRow.style.setProperty('--lib-depth', '0');

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = `lib-toggle${isCollapsed ? ' collapsed' : ''}`;
    toggle.innerHTML = '<svg class="chev"><use href="#i-chevron"/></svg>';
    toggle.setAttribute('aria-label', src);

    const srcBtn = document.createElement('button');
    srcBtn.type = 'button';
    srcBtn.className = 'lib-btn';
    srcBtn.title = src;
    srcBtn.innerHTML = `<span class="lib-btn-main"><svg class="ic"><use href="#i-folder"/></svg><span class="lib-name"></span></span><span class="tree-meta">${srcItems.length}</span>`;
    srcBtn.querySelector('.lib-name').textContent = src;

    const childrenWrap = document.createElement('div');
    childrenWrap.className = 'lib-children';
    childrenWrap.hidden = isCollapsed;

    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      if (state.collapsedLibSources.has(src)) {
        state.collapsedLibSources.delete(src);
      } else {
        state.collapsedLibSources.add(src);
      }
      renderAssetsLibraryTree();
    });
    srcBtn.addEventListener('click', () => {
      state.collapsedLibSources.delete(src);
      selectLibraryNode(src, 'all');
    });

    containerRow.append(toggle, srcBtn);
    frag.appendChild(containerRow);

    for (const def of kindDefs) {
      const count = srcItems.filter((a) => a.kind === def.kind).length;
      if (count === 0) continue;

      const childActive = isSrcSelected && state.assetFilter === def.kind;
      const childRow = document.createElement('div');
      childRow.className = `lib-row${childActive ? ' active' : ''}`;
      childRow.style.setProperty('--lib-depth', '1');

      const leaf = document.createElement('span');
      leaf.className = 'lib-toggle leaf';

      const childBtn = document.createElement('button');
      childBtn.type = 'button';
      childBtn.className = 'lib-btn';
      const label = t(def.labelKey);
      childBtn.title = `${src} › ${label}`;
      childBtn.innerHTML = `<span class="lib-btn-main"><svg class="ic"><use href="${def.icon}"/></svg><span class="lib-name"></span></span><span class="tree-meta">${count}</span>`;
      childBtn.querySelector('.lib-name').textContent = label;
      childBtn.addEventListener('click', () => selectLibraryNode(src, def.kind));

      childRow.append(leaf, childBtn);
      childrenWrap.appendChild(childRow);
    }

    frag.appendChild(childrenWrap);
  }

  treeEl.appendChild(frag);
}

function refreshAssetsView() {
  const grid = $('img-grid');
  if (!grid) return;
  applyAssetControlsUI();
  const sources = state.assetSources?.length ? state.assetSources : ['Resources'];
  const activeSource = sources.includes(state.assetSource) ? state.assetSource : 'all';
  const dockHidden = !isHudDockOpen('assets');
  if (dockHidden) {
    cancelAssetPreviews(grid);
    previewRenderer.cancelPending();
    renderAssetsLibraryTree();
    return;
  }
  const { shown } = renderUnifiedAssetsView(grid, state.unifiedAssets, {
    filterKind: state.assetFilter,
    filterSource: activeSource,
    query: $('img-search')?.value || '',
    viewMode: state.assetView,
    previewRenderer,
    viewport,
    onOpenAsset: openAssetItem,
    onInspectImage: openImageLightbox,
    emptyText: state.session ? '' : t('assets.empty'),
  });
  const srcLabel = $('assets-source-label');
  if (srcLabel) {
    const containerName = activeSource === 'all'
      ? (sources.length === 1 ? sources[0] : t('assets.allContainers'))
      : activeSource;
    const filterMap = {
      model3d: 'assets.models',
      anim3d: 'assets.anim',
      level: 'assets.levels',
      image: 'assets.images',
      ui: 'assets.ui',
      video: 'assets.video',
      script: 'assets.scripts',
      audio: 'assets.audio',
      transcript: 'assets.transcripts',
      note: 'assets.notes',
    };
    const kindKey = filterMap[state.assetFilter];
    srcLabel.textContent = kindKey
      ? `${containerName} › ${t(kindKey)} · ${shown}`
      : `${containerName} · ${shown}`;
  }
  renderAssetsLibraryTree();
}

async function openAssetItem(asset) {
  if (!asset) return;
  if (isHudDockOpen('assets') && state.dock.fullscreen) {
    setDockFullscreen(false);
  }
  if (asset.kind === 'model3d') {
    await switchCenterTab('scene3d');
    await selectS3D(typeof asset.ref === 'string' && asset.format ? { name: asset.ref, format: asset.format } : asset.ref);
    if (isCompactViewport()) closeDrawers();
  } else if (asset.kind === 'anim3d') {
    await switchCenterTab('scene3d');
    await selectM3D(asset.ref);
    if (isCompactViewport()) closeDrawers();
  } else if (asset.kind === 'level') {
    await switchCenterTab('scene3d');
    await selectWec(asset.ref, null);
    if (isCompactViewport()) closeDrawers();
  } else if (asset.kind === 'image') {
    await openImageLightbox(asset);
  } else if (asset.kind === 'transcript' || asset.kind === 'note') {
    await switchCenterTab('reader');
    renderReaderPanel({ initialBoardId: asset.ref?.boardId || asset.ref?.id || '' });
    if (isCompactViewport()) closeDrawers();
  } else if (asset.kind === 'script') {
    await switchCenterTab('video');
    const target = document.querySelector(`[data-demo-name="${CSS.escape(asset.name)}"]`);
    target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } else if (asset.kind === 'ui') {
    if (typeof state.session?.decodeBsScreen === 'function') {
      const res = await state.session.decodeBsScreen(asset.ref);
      if (res?.canvas) {
        openImageLightbox({
          name: asset.name,
          meta: `${res.width || res.canvas.width}×${res.height || res.canvas.height} · BS v${res.version || 2} q=${res.qscale || '?'}`,
          canvas: res.canvas,
        });
      }
      return;
    }
    await switchCenterTab('video');
  } else if (asset.kind === 'video') {
    await switchCenterTab('video');
    const strList = $('video-str-list');
    if (typeof strList?._selectVideoByName === 'function') {
      strList._selectVideoByName(asset.name);
      return;
    }
    const target = document.querySelector(`[data-video-name="${CSS.escape(asset.name)}"]`);
    target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } else if (asset.kind === 'audio') {
    await switchCenterTab('audio');
    const detailsList = document.querySelectorAll('#sfx-list details.group-box');
    for (const det of detailsList) {
      const title = det.querySelector('.summary-title')?.textContent;
      if (title === asset.name) {
        det.open = true;
        det.scrollIntoView({ behavior: 'smooth', block: 'start' });
        break;
      }
    }
  }
}

function countTreeNodes(nodes) {
  let n = 0;
  for (const node of nodes || []) {
    n += 1 + countTreeNodes(node.children);
  }
  return n;
}

function filterSceneGraph(nodes, q) {
  if (!q) return nodes;
  const out = [];
  for (const node of nodes || []) {
    const selfMatch =
      String(node.name || '').toLowerCase().includes(q) ||
      String(node.kind || '').toLowerCase().includes(q) ||
      String(node.meta || '').toLowerCase().includes(q);
    const matchedChildren = filterSceneGraph(node.children || [], q);
    if (selfMatch || matchedChildren.length) {
      out.push({
        ...node,
        children: selfMatch ? (node.children || []) : matchedChildren,
      });
    }
  }
  return out;
}

function collectNodeMap(nodes, map = new Map()) {
  for (const n of (nodes || [])) {
    map.set(n.id, n);
    if (n.children?.length) collectNodeMap(n.children, map);
  }
  return map;
}

function getSelectedSceneNodes() {
  const map = collectNodeMap(state.activeHierNodes);
  const out = [];
  for (const id of state.selectedNodeIds) {
    const node = map.get(id);
    if (node) out.push(node);
  }
  return out;
}

function syncHierarchySelectionClasses() {
  const list = $('tree-list');
  if (!list) return;
  list.querySelectorAll('.hier-row[data-node-id]').forEach((r) => {
    const id = r.dataset.nodeId;
    r.classList.toggle('active', state.selectedNodeIds.has(id));
  });
}

function setNodeVisibilityBatch(nodes, nextVisible) {
  let touched3D = false;
  for (const node of nodes) {
    if (node.object) {
      node.object.visible = nextVisible;
      touched3D = true;
    }
    node.visible = nextVisible;
    const row = $('tree-list')?.querySelector(`.hier-row[data-node-id="${CSS.escape(node.id)}"]`);
    if (row) {
      row.classList.toggle('muted', !nextVisible);
      const eyeBtn = row.querySelector('.hier-eye');
      if (eyeBtn) {
        eyeBtn.classList.toggle('muted', !nextVisible);
        const use = eyeBtn.querySelector('use');
        if (use) use.setAttribute('href', nextVisible ? '#i-eye' : '#i-eye-off');
      }
    }
  }
  if (touched3D) viewport.requestRender();
  syncSelectionInspector();
}

function clearNodeSelection() {
  state.selectedNodeId = null;
  state.selectedNodeIds.clear();
  state.selectionAnchorId = null;
  syncHierarchySelectionClasses();
  viewport.setHighlightedObjects([]);
  if (state.rootSelectionRows?.length) {
    setKv($('insp-selection'), state.rootSelectionRows);
  }
}

function syncSelectionInspector() {
  const selected = getSelectedSceneNodes();
  if (!selected.length) {
    viewport.setHighlightedObjects([]);
    if (state.rootSelectionRows?.length) {
      setKv($('insp-selection'), state.rootSelectionRows);
    }
    return;
  }
  viewport.setHighlightedObjects(selected.map((n) => n.object).filter(Boolean));
  if (selected.length === 1) {
    inspectSceneNode(selected[0]);
    return;
  }
  const box = $('insp-selection');
  const visibleCount = selected.filter((n) => (n.object ? n.object.visible !== false : n.visible !== false)).length;
  const objs = selected.map((n) => n.object).filter(Boolean);
  const meshCount = objs.filter((o) => o.isMesh).length;
  const rows = [
    [t('insp.selectedCount'), String(selected.length)],
    [t('insp.visibleCount'), `${visibleCount} / ${selected.length}`],
    ['Type', meshCount === selected.length ? 'MESH' : 'MIXED'],
  ];
  setKv(box, rows);

  const anyVisible = visibleCount > 0;
  const actions = document.createElement('div');
  actions.className = 'insp-selection-actions';

  const visBtn = document.createElement('button');
  visBtn.type = 'button';
  visBtn.className = 'btn compact';
  visBtn.innerHTML = `<svg class="ic"><use href="${anyVisible ? '#i-eye-off' : '#i-eye'}"/></svg><span>${anyVisible ? t('insp.hide') : t('insp.show')}</span>`;
  visBtn.addEventListener('click', () => setNodeVisibilityBatch(selected, !anyVisible));
  actions.appendChild(visBtn);

  if (objs.length) {
    const focusBtn = document.createElement('button');
    focusBtn.type = 'button';
    focusBtn.className = 'btn compact';
    focusBtn.textContent = t('insp.focusSelected');
    focusBtn.addEventListener('click', () => viewport.focusObjects(objs));
    actions.appendChild(focusBtn);
  }

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'btn compact';
  clearBtn.textContent = t('insp.clearHighlight');
  clearBtn.addEventListener('click', clearNodeSelection);
  actions.appendChild(clearBtn);

  box.appendChild(actions);
}

function inspectSceneNode(node) {
  if (!node) return;
  const obj = node.object || null;
  const isVisible = obj ? obj.visible !== false : node.visible !== false;
  const rows = [
    ['Type', String(node.kind || 'node').toUpperCase()],
    ['Name', node.name || '—'],
    ['Visible', isVisible ? 'Yes' : 'No'],
  ];
  if (node.meta) rows.push(['Detail', node.meta]);
  if (node.children?.length) rows.push(['Children', String(node.children.length)]);
  if (obj?.isMesh && obj.geometry?.attributes?.position) {
    rows.push(['Vertices', String(obj.geometry.attributes.position.count)]);
    const pm = obj.userData?.psxMat;
    if (pm) rows.push(['TPAGE / CLUT', `P${pm.pg} / C${pm.clut}`]);
    rows.push(['UV', obj.geometry.attributes.uv ? 'Yes' : 'No']);
  }
  if (obj?.position) {
    rows.push(['Position', `${obj.position.x.toFixed(1)}, ${obj.position.y.toFixed(1)}, ${obj.position.z.toFixed(1)}`]);
  }
  if (obj?.rotation) {
    const r2d = 180 / Math.PI;
    rows.push(['Rotation', `${(obj.rotation.x * r2d).toFixed(0)}°, ${(obj.rotation.y * r2d).toFixed(0)}°, ${(obj.rotation.z * r2d).toFixed(0)}°`]);
  }
  const box = $('insp-selection');
  setKv(box, rows);

  const actions = document.createElement('div');
  actions.className = 'insp-selection-actions';

  const visBtn = document.createElement('button');
  visBtn.type = 'button';
  visBtn.className = 'btn compact';
  visBtn.innerHTML = `<svg class="ic"><use href="${isVisible ? '#i-eye-off' : '#i-eye'}"/></svg><span>${isVisible ? t('insp.hide') : t('insp.show')}</span>`;
  visBtn.addEventListener('click', () => setNodeVisibilityBatch([node], !isVisible));
  actions.appendChild(visBtn);

  if (obj) {
    const focusBtn = document.createElement('button');
    focusBtn.type = 'button';
    focusBtn.className = 'btn compact';
    focusBtn.textContent = t('insp.focusPart');
    focusBtn.addEventListener('click', () => viewport.focusObject(obj));
    actions.appendChild(focusBtn);
  }

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'btn compact';
  clearBtn.textContent = t('insp.clearHighlight');
  clearBtn.addEventListener('click', clearNodeSelection);
  actions.appendChild(clearBtn);

  box.appendChild(actions);
}

function collectExpandableNodeIds(nodes, out = new Set()) {
  if (!Array.isArray(nodes)) return out;
  for (const n of nodes) {
    if (n?.children?.length) {
      out.add(n.id);
      collectExpandableNodeIds(n.children, out);
    }
  }
  return out;
}

function syncHierarchyToggleAllBtn() {
  const btn = $('btn-hier-toggle-all');
  if (!btn) return;
  const expandable = collectExpandableNodeIds(state.activeHierNodes);
  if (!expandable.size) {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  let anyExpanded = false;
  for (const id of expandable) {
    if (!state.collapsedNodeIds.has(id)) {
      anyExpanded = true;
      break;
    }
  }
  const use = $('hier-toggle-all-icon')?.querySelector('use');
  if (use) use.setAttribute('href', anyExpanded ? '#i-fold' : '#i-unfold');
  const label = t(anyExpanded ? 'hier.collapseAll' : 'hier.expandAll');
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.dataset.state = anyExpanded ? 'expanded' : 'collapsed';
}

function toggleAllHierarchyNodes() {
  const expandable = collectExpandableNodeIds(state.activeHierNodes);
  if (!expandable.size) return;
  let anyExpanded = false;
  for (const id of expandable) {
    if (!state.collapsedNodeIds.has(id)) {
      anyExpanded = true;
      break;
    }
  }
  if (anyExpanded) {
    for (const id of expandable) state.collapsedNodeIds.add(id);
  } else {
    state.collapsedNodeIds.clear();
  }
  renderHierarchy(wecHierNodes);
}

function getActiveSceneGraphRaw() {
  const customGraph = typeof state.session?.raw?.getSceneGraph === 'function'
    ? state.session.raw.getSceneGraph(state.selectedLabel)
    : null;
  const rawNodes = Array.isArray(customGraph) ? customGraph : viewport.getSceneGraph();
  return rawNodes || [];
}

function collapseAllActiveHierarchy() {
  const rawNodes = getActiveSceneGraphRaw();
  state.collapsedNodeIds = collectExpandableNodeIds(rawNodes);
  return rawNodes;
}

function renderHierarchy(precomputedNodes = null) {
  const list = $('tree-list');
  const countEl = $('hier-count');
  list.innerHTML = '';

  state.activeHierNodes = Array.isArray(precomputedNodes) ? precomputedNodes : getActiveSceneGraphRaw();

  const totalCount = countTreeNodes(state.activeHierNodes);
  if (countEl) countEl.textContent = String(totalCount);

  if (!state.activeHierNodes.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state-inline';
    empty.textContent = t('hier.empty');
    list.appendChild(empty);
    syncHierarchyToggleAllBtn();
    return;
  }

  const q = $('tree-filter').value.trim().toLowerCase();
  const visibleNodes = filterSceneGraph(state.activeHierNodes, q);
  if (!visibleNodes.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state-inline';
    empty.textContent = 'No matching nodes.';
    list.appendChild(empty);
    syncHierarchyToggleAllBtn();
    return;
  }

  const frag = document.createDocumentFragment();

  const buildBranch = (node, depth, parentEl) => {
    const hasChildren = Boolean(node.children?.length);
    const isCollapsed = !q && state.collapsedNodeIds.has(node.id);
    const isVisible = node.object ? node.object.visible !== false : node.visible !== false;

    const row = document.createElement('div');
    row.dataset.nodeId = node.id;
    row.className = 'hier-row' +
      (state.selectedNodeIds.has(node.id) ? ' active' : '') +
      (isVisible ? '' : ' muted');
    row.style.setProperty('--depth', String(Math.min(depth, 4)));

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'hier-toggle' + (hasChildren ? '' : ' leaf') + (isCollapsed ? ' collapsed' : '');
    toggle.innerHTML = '<svg class="chev"><use href="#i-chevron"/></svg>';
    toggle.setAttribute('aria-label', 'Toggle children');

    const nodeBtn = document.createElement('button');
    nodeBtn.type = 'button';
    nodeBtn.className = 'hier-node-btn';
    nodeBtn.title = node.name || '';
    const nameEl = document.createElement('span');
    nameEl.className = 'hier-name';
    nameEl.textContent = node.name;
    const metaEl = document.createElement('span');
    metaEl.className = 'tree-meta';
    metaEl.textContent = node.meta || node.kind;
    nodeBtn.append(nameEl, metaEl);

    const eyeBtn = document.createElement('button');
    eyeBtn.type = 'button';
    eyeBtn.className = 'hier-eye' + (isVisible ? '' : ' muted');
    eyeBtn.title = t('hier.visibility');
    eyeBtn.setAttribute('aria-label', t('hier.visibility'));
    eyeBtn.innerHTML = `<svg class="ic"><use href="${isVisible ? '#i-eye' : '#i-eye-off'}"/></svg>`;

    const childrenWrap = hasChildren ? document.createElement('div') : null;
    let childrenBuilt = false;
    const ensureChildrenBuilt = () => {
      if (!childrenWrap || childrenBuilt) return;
      childrenBuilt = true;
      const cFrag = document.createDocumentFragment();
      for (const ch of node.children) buildBranch(ch, depth + 1, cFrag);
      childrenWrap.appendChild(cFrag);
    };
    if (childrenWrap) {
      childrenWrap.className = 'hier-children';
      childrenWrap.hidden = isCollapsed;
      if (!isCollapsed) ensureChildrenBuilt();
    }

    if (hasChildren) {
      toggle.addEventListener('click', (e) => {
        e.stopPropagation();
        if (state.collapsedNodeIds.has(node.id)) {
          state.collapsedNodeIds.delete(node.id);
          toggle.classList.remove('collapsed');
          ensureChildrenBuilt();
          childrenWrap.hidden = false;
        } else {
          state.collapsedNodeIds.add(node.id);
          toggle.classList.add('collapsed');
          childrenWrap.hidden = true;
        }
        syncHierarchyToggleAllBtn();
      });
    }

    nodeBtn.addEventListener('click', (e) => {
      const multiKey = e.ctrlKey || e.metaKey;
      const rangeKey = e.shiftKey;
      if (rangeKey && state.selectionAnchorId) {
        const rows = Array.from(list.querySelectorAll('.hier-row[data-node-id]'))
          .filter((r) => !r.closest('.hier-children[hidden]'));
        const ids = rows.map((r) => r.dataset.nodeId);
        const a = ids.indexOf(state.selectionAnchorId);
        const b = ids.indexOf(node.id);
        if (a !== -1 && b !== -1) {
          if (!multiKey) state.selectedNodeIds.clear();
          const [start, end] = a <= b ? [a, b] : [b, a];
          for (let i = start; i <= end; i++) state.selectedNodeIds.add(ids[i]);
          state.selectedNodeId = node.id;
          syncHierarchySelectionClasses();
          syncSelectionInspector();
          return;
        }
      }
      if (multiKey) {
        if (state.selectedNodeIds.has(node.id)) {
          state.selectedNodeIds.delete(node.id);
          state.selectedNodeId = state.selectedNodeIds.size ? Array.from(state.selectedNodeIds).pop() : null;
        } else {
          state.selectedNodeIds.add(node.id);
          state.selectedNodeId = node.id;
        }
        state.selectionAnchorId = node.id;
        syncHierarchySelectionClasses();
        syncSelectionInspector();
        return;
      }
      if (state.selectedNodeIds.size === 1 && state.selectedNodeIds.has(node.id)) {
        clearNodeSelection();
        return;
      }
      state.selectedNodeIds.clear();
      state.selectedNodeIds.add(node.id);
      state.selectedNodeId = node.id;
      state.selectionAnchorId = node.id;
      syncHierarchySelectionClasses();
      syncSelectionInspector();
    });

    eyeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const next = !(node.object ? node.object.visible !== false : node.visible !== false);
      setNodeVisibilityBatch([node], next);
    });

    row.append(toggle, nodeBtn, eyeBtn);
    parentEl.appendChild(row);

    if (childrenWrap) {
      parentEl.appendChild(childrenWrap);
    }
  };

  for (const node of visibleNodes) buildBranch(node, 0, frag);
  list.appendChild(frag);
  syncHierarchyToggleAllBtn();
}

function fillSelect(sel, count) {
  sel.innerHTML = '';
  for (let i = 0; i < Math.max(1, count); i++) {
    const o = document.createElement('option'); o.value = String(i); o.textContent = `f${i}`;
    sel.appendChild(o);
  }
  sel.disabled = count <= 1;
}

function renderM3ATrackControls(tracks) {
  const container = $('m3a-track-controls');
  container.replaceChildren();
  _m3aSelectMap.clear();
  for (const track of tracks || []) {
    const field = document.createElement('label');
    field.className = 'anim-m3a-field';
    const title = document.createElement('span');
    title.textContent = `${track.label || track.id} (M3A)`;
    const select = document.createElement('select');
    select.className = 'select compact';
    select.dataset.m3aTrackId = track.id;
    select.setAttribute('aria-label', title.textContent);
    fillSelect(select, (track.data || track.m3a)?.nFrames || 0);
    select.value = String(track.frame);
    _m3aSelectMap.set(track.id, select);
    field.append(title, select);
    container.appendChild(field);
  }
}

function syncM3DFpsControls() {
  $('anim-fps').disabled = !$('anim-manual-fps').checked;
}

function configureAnimControls(frameCount, playback = null) {
  const maxFrame = Math.max(0, frameCount - 1);
  _hudAnimCache.lastFrame = 0;
  _hudAnimCache.lastMax = maxFrame;
  $('anim-scrubber').max = String(maxFrame);
  $('anim-scrubber').value = '0';
  $('anim-scrubber').disabled = maxFrame <= 0;
  $('anim-frame-label').textContent = `0 / ${maxFrame}`;
  $('anim-manual-fps').checked = false;
  const fpsInput = $('anim-fps');
  fpsInput.setCustomValidity('');
  const manualFpsOptions = playback?.manualFpsOptions ?? [20, 30, 60];
  const fpsOptions = new Set([viewport.animDefaultFps, ...manualFpsOptions]);
  fpsInput.replaceChildren(...[...fpsOptions]
    .sort((a, b) => a - b)
    .map((fps) => {
      const option = document.createElement('option');
      option.value = String(fps);
      option.textContent = String(fps);
      return option;
    }));
  fpsInput.value = String(viewport.animDefaultFps);
  syncM3DFpsControls();
}

function stopActionTimelinePlayback() {
  const timeline = state.actionTimeline;
  if (timeline?.timer) {
    cancelAnimationFrame(timeline.timer);
    timeline.timer = 0;
  }
  const toggle = $('timeline-toggle');
  if (toggle) toggle.textContent = t('timeline.play');
}

function resetActionTimeline() {
  stopActionTimelinePlayback();
  state.actionTimeline = null;
}

function getActionTimelinePreset(timeline) {
  return timeline.options.find((preset) => preset.id === timeline.selectedId) || timeline.options[0];
}

function sampleActionTimelinePreset(preset, tick) {
  if (preset.kind === 'selector') {
    return {
      ...sampleActionScript(preset.script, tick),
      input: {
        movement_value: preset.movementValue,
        has_linked_actor: preset.hasLinkedActor,
      },
    };
  }
  return sampleActionScript(preset.script, tick);
}

function toggleActionTimelinePlayback() {
  const timeline = state.actionTimeline;
  if (!timeline) return;
  const preset = getActionTimelinePreset(timeline);
  if (!preset) return;
  if (timeline.timer) {
    stopActionTimelinePlayback();
    return;
  }
  if (timeline.tick >= preset.durationTicks - 1) timeline.tick = 0;
  if (viewport.animPlaying) viewport.setAnimationPlaying(false);
  $('anim-toggle').textContent = t('insp.play');
  $('timeline-toggle').textContent = t('timeline.pause');
  const rate = Number(viewport.animFps);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new RangeError('Timeline preview requires a positive finite Animation FPS.');
  }
  const stepMs = 1000 / rate;
  const loopEl = $('timeline-loop');
  let lastTs = performance.now();
  let accMs = 0;
  const stepLoop = (now) => {
    if (!timeline.timer || state.actionTimeline !== timeline) return;
    if (document.hidden) {
      lastTs = now;
      timeline.timer = requestAnimationFrame(stepLoop);
      return;
    }
    const dtMs = Math.min(250, Math.max(0, now - lastTs));
    lastTs = now;
    accMs += dtMs;
    const steps = Math.floor(accMs / stepMs);
    if (steps > 0) {
      accMs -= steps * stepMs;
      let nextTick = timeline.tick + steps;
      if (nextTick >= preset.durationTicks) {
        if (loopEl?.checked) {
          nextTick %= Math.max(1, preset.durationTicks);
        } else {
          timeline.tick = preset.durationTicks - 1;
          renderActionTimelineFrame();
          stopActionTimelinePlayback();
          return;
        }
      }
      if (nextTick !== timeline.tick) {
        timeline.tick = nextTick;
        renderActionTimelineFrame();
      }
    }
    timeline.timer = requestAnimationFrame(stepLoop);
  };
  timeline.timer = requestAnimationFrame(stepLoop);
}

function appendActionTimelineTrack(container, labelKey, segments, windowTicks, trackName) {
  const row = document.createElement('div');
  row.className = `action-timeline-track action-timeline-track-${trackName}`;
  const label = document.createElement('span');
  label.className = 'action-timeline-track-label';
  label.textContent = t(labelKey);
  const band = document.createElement('div');
  band.className = 'action-timeline-track-band';

  for (const segment of segments) {
    const bar = document.createElement('div');
    const width = ((segment.end - segment.start) / windowTicks) * 100;
    bar.className = `action-timeline-segment${segment.className ? ` ${segment.className}` : ''}`;
    bar.style.left = `${(segment.start / windowTicks) * 100}%`;
    bar.style.width = `${width}%`;
    bar.title = segment.title;
    if (width >= 12) bar.textContent = segment.label;
    band.appendChild(bar);
  }

  const playhead = document.createElement('div');
  playhead.className = 'action-timeline-playhead';
  band.appendChild(playhead);
  row.append(label, band);
  container.appendChild(row);
}

function renderActionTimelineTracks() {
  const timeline = state.actionTimeline;
  const ruler = $('timeline-ruler');
  const tracks = $('timeline-tracks');
  if (!timeline || !ruler || !tracks) return;
  const preset = getActionTimelinePreset(timeline);
  if (!preset) return;
  const windowTicks = preset.durationTicks;
  ruler.replaceChildren();
  tracks.replaceChildren();

  const rulerSpacer = document.createElement('span');
  rulerSpacer.className = 'action-timeline-ruler-spacer';
  ruler.appendChild(rulerSpacer);
  const tickStep = windowTicks > 240 ? 100 : windowTicks > 120 ? 50 : 20;
  for (let tick = 0; tick < windowTicks; tick += tickStep) {
    const mark = document.createElement('span');
    mark.className = 'action-timeline-ruler-mark mono';
    mark.style.left = `${(tick / windowTicks) * 100}%`;
    mark.textContent = String(tick);
    ruler.appendChild(mark);
  }

  const samples = Array.from({ length: windowTicks }, (_, tick) =>
    sampleActionTimelinePreset(preset, tick));
  const groupSegments = (getValue, getLabel, getTitle, getClassName = () => '') => {
    const segments = [];
    let start = 0;
    let previous = getValue(samples[0], 0);
    for (let tick = 1; tick <= samples.length; tick += 1) {
      const next = tick < samples.length ? getValue(samples[tick], tick) : Symbol('end');
      if (tick < samples.length && Object.is(next, previous)) continue;
      segments.push({
        start,
        end: tick,
        label: getLabel(previous),
        title: getTitle(previous),
        className: getClassName(previous),
      });
      start = tick;
      previous = next;
    }
    return segments;
  };

  if (preset.kind === 'selector') {
    appendActionTimelineTrack(
      tracks,
      'timeline.inputs',
      [{ start: 0, end: windowTicks, label: `m=${preset.movementValue}`, title: `movement=${preset.movementValue}` }],
      windowTicks,
      'inputs',
    );
    appendActionTimelineTrack(
      tracks,
      'timeline.link',
      [{
        start: 0,
        end: windowTicks,
        label: preset.hasLinkedActor ? 'actor+368' : '—',
        title: preset.hasLinkedActor ? 'Linked actor pointer present' : 'No linked actor pointer',
        className: preset.hasLinkedActor ? 'linked' : 'unlinked',
      }],
      windowTicks,
      'link',
    );
  }
  appendActionTimelineTrack(
    tracks,
    'timeline.action',
    [{ start: 0, end: windowTicks, label: `A${preset.actionId}`, title: `Action ${preset.actionId}`, className: `action-${preset.actionId}` }],
    windowTicks,
    'action',
  );
  appendActionTimelineTrack(
    tracks,
    'timeline.body',
    groupSegments(
      (sample) => sample.bodyFrame,
      (frame) => frame === null ? t('timeline.noBodyFrames') : `f${frame}`,
      (frame) => frame === null ? t('timeline.noBodyFrames') : `M3D frame ${frame}`,
    ),
    windowTicks,
    'body',
  );
}

function renderActionTimelineFrame() {
  const timeline = state.actionTimeline;
  if (!timeline) return;
  const preset = getActionTimelinePreset(timeline);
  if (!preset) return;
  const cache = timeline._uiCache || (timeline._uiCache = {
    lastTick: -1,
    lastBodyFrame: -1,
    lastTickLabel: '',
    lastReadout: '',
    lastPlayheadPos: '',
    animToggleEl: null,
    animScrubEl: null,
    animLabelEl: null,
    tlScrubEl: null,
    tlTickLabelEl: null,
    tlReadoutEl: null,
    tlTracksEl: null,
  });
  const sample = sampleActionTimelinePreset(preset, timeline.tick);
  const activeModel = viewport.activeAnimatedModel;
  const maxFrame = activeModel ? activeModel.parsed.nFrames - 1 : 0;
  const frameAvailable = sample.bodyFrame === null || sample.bodyFrame <= maxFrame;
  if (viewport.animPlaying) {
    viewport.setAnimationPlaying(false);
    const animToggle = cache.animToggleEl || (cache.animToggleEl = $('anim-toggle'));
    const playText = t('insp.play');
    if (animToggle && animToggle.textContent !== playText) animToggle.textContent = playText;
  }
  if (sample.bodyFrame !== null) {
    const renderedFrame = Math.min(sample.bodyFrame, Math.max(0, maxFrame));
    if (cache.lastBodyFrame !== renderedFrame) {
      cache.lastBodyFrame = renderedFrame;
      viewport.setAnimFrame(renderedFrame);
      const animScrub = cache.animScrubEl || (cache.animScrubEl = $('anim-scrubber'));
      const animLabel = cache.animLabelEl || (cache.animLabelEl = $('anim-frame-label'));
      const nextFrameStr = String(renderedFrame);
      if (animScrub && animScrub.value !== nextFrameStr) animScrub.value = nextFrameStr;
      if (animLabel) animLabel.textContent = `${renderedFrame} / ${Math.max(0, maxFrame)}`;
      _hudAnimCache.lastFrame = renderedFrame;
      _hudAnimCache.lastMax = Math.max(0, maxFrame);
    }
  }
  if (cache.lastTick !== timeline.tick) {
    cache.lastTick = timeline.tick;
    const tlScrub = cache.tlScrubEl || (cache.tlScrubEl = $('timeline-scrubber'));
    const nextTickStr = String(timeline.tick);
    if (tlScrub && tlScrub.value !== nextTickStr) tlScrub.value = nextTickStr;
  }
  const tickLabelText = `${timeline.tick} / ${preset.durationTicks - 1}`;
  if (cache.lastTickLabel !== tickLabelText) {
    cache.lastTickLabel = tickLabelText;
    const tlTickLabel = cache.tlTickLabelEl || (cache.tlTickLabelEl = $('timeline-tick-label'));
    if (tlTickLabel) tlTickLabel.textContent = tickLabelText;
  }
  const frameLabel = sample.bodyFrame === null
    ? t('timeline.noBodyFrames')
    : `${t('timeline.body')} ${sample.bodyFrame}`;
  const frameWarning = frameAvailable ? '' : ` · ${t('timeline.frameOutOfRange')}`;
  const readoutText =
    `${t('timeline.action')} A${sample.actionId} · ${frameLabel} · ${t('timeline.tick')} ${timeline.tick}${frameWarning}`;
  if (cache.lastReadout !== readoutText) {
    cache.lastReadout = readoutText;
    const tlReadout = cache.tlReadoutEl || (cache.tlReadoutEl = $('timeline-readout'));
    if (tlReadout) tlReadout.textContent = readoutText;
  }
  const playheadRatio = preset.durationTicks > 1 ? (timeline.tick / (preset.durationTicks - 1)) : 0;
  const playheadPos = playheadRatio.toFixed(5);
  if (cache.lastPlayheadPos !== playheadPos) {
    cache.lastPlayheadPos = playheadPos;
    const tracksEl = cache.tlTracksEl || (cache.tlTracksEl = $('timeline-tracks'));
    tracksEl?.style.setProperty('--tl-pos', playheadPos);
  }
}

function renderActionTimeline() {
  const timeline = state.actionTimeline;
  if (!timeline) return;
  const preset = getActionTimelinePreset(timeline);
  if (!preset) return;
  timeline._uiCache = null;
  const select = $('timeline-state-select');
  select.replaceChildren();
  const selectorGroup = document.createElement('optgroup');
  selectorGroup.label = t('timeline.selectorPresets');
  const actionGroup = document.createElement('optgroup');
  actionGroup.label = t('timeline.actionScripts');
  for (const optionState of timeline.options) {
    const option = document.createElement('option');
    option.value = optionState.id;
    if (optionState.kind === 'selector') {
      const branchLabel = optionState.hasLinkedActor
        ? t('timeline.stateLinked')
        : t('timeline.stateUnlinked');
      const movementLabel = optionState.min === null
        ? `${t('timeline.atMost')} ${optionState.max}`
        : optionState.max === null
          ? `${t('timeline.atLeast')} ${optionState.min}`
          : `${optionState.min}–${optionState.max}`;
      option.textContent =
        `${branchLabel} · ${t('timeline.movement')} ${movementLabel} · A${optionState.actionId}`;
      selectorGroup.appendChild(option);
    } else {
      const ranges = optionState.script.poseRanges
        .slice(0, 3)
        .map((range) => range.start === range.end ? String(range.start) : `${range.start}–${range.end}`)
        .join(', ');
      option.textContent = ranges
        ? `A${optionState.actionId} · ${ranges}${optionState.script.poseRanges.length > 3 ? ', …' : ''}`
        : `A${optionState.actionId} · ${t('timeline.noBodyFrames')}`;
      actionGroup.appendChild(option);
    }
  }
  select.append(selectorGroup, actionGroup);
  select.value = timeline.selectedId;
  $('timeline-scrubber').max = String(preset.durationTicks - 1);
  $('timeline-toggle').disabled = preset.durationTicks <= 1;
  $('timeline-source').textContent =
    `${timeline.profile.region} · actor ${timeline.actorType} · ${preset.kind === 'selector' ? (preset.hasLinkedActor ? 'actor+368' : 'no actor+368') : t('timeline.scriptOrder')} · ${timeline.profile.actor_types[timeline.actorType].action_table_vma}`;
  $('timeline-toggle').textContent = timeline.timer ? t('timeline.pause') : t('timeline.play');
  renderActionTimelineTracks();
  renderActionTimelineFrame();
}

async function selectS3D(entryOrName) {
  const name = typeof entryOrName === 'string' ? entryOrName : (entryOrName?.name || entryOrName?.path || '');
  if (!name) return;
  const format = typeof entryOrName === 'object' && entryOrName?.format
    ? String(entryOrName.format).replace(/^\./, '').toUpperCase()
    : 'S3D';
  const mountToken = state.mountToken;
  const progressId = beginHeaderProgress('progress.loadAsset', name);
  try {
    const parsed = await viewport.showS3D(entryOrName);
    if (!parsed || mountToken !== state.mountToken) return;
    state.selectedLabel = name;
    state.selectedNodeId = null;
    state.selectedNodeIds.clear();
    state.selectionAnchorId = null;
    const m3dHierNodes = collapseAllActiveHierarchy();
    const frameCount = parsed.animation?.nFrames || 0;
    state.dock.hasAnim = frameCount > 1;
    state.dock.hasTimeline = false;
    resetActionTimeline();
    $('anim-deck-m3a').hidden = true;
    if (state.dock.hasAnim) {
      configureAnimControls(frameCount);
      $('anim-toggle').textContent = t('insp.pause');
    }
    syncDockUI({
      preferredTab: state.dock.hasAnim ? 'anim' : null,
      autoExpand: state.dock.hasAnim,
    });
    $('insp-level-box').hidden = true;
    const referenced = typeof state.session?.isS3DReferencedByWec === 'function'
      ? Boolean(state.session.isS3DReferencedByWec(name))
      : !Boolean(state.session?.isS3DUnused?.(name));
    state.rootSelectionRows = [
      ['Type', `.${format}`],
      ['Name', name],
      ['WEC reference', referenced ? 'Yes' : 'No (not in available .WEC files)'],
      ['Vertices', String(parsed.vCnt)],
      ['FT3 / FT4', `${parsed.ft3} / ${parsed.ft4}`],
      ['Materials', String(parsed.buckets.length)],
    ];
    setKv($('insp-selection'), state.rootSelectionRows);
    viewport.setHighlightedObject(null);
    syncPageMeta(name, 'model3d');
    syncSlideHudKv();
    pipController.syncTitles();
    renderHierarchy();
  } finally {
    endHeaderProgress(progressId);
  }
}

async function selectM3D(item) {
  const label = item?.label || item?.key || 'actor';
  const progressId = beginHeaderProgress('progress.loadAsset', label);
  let st = null;
  try {
    st = await viewport.showM3D(item);
  } catch (err) {
    showBanner(`${t('status.errorPrefix')} ${err.message}`, 'error');
    return;
  } finally {
    endHeaderProgress(progressId);
  }
  if (!st) return;
  stopActionTimelinePlayback();
  state.selectedLabel = label;
  state.selectedNodeId = null;
  state.selectedNodeIds.clear();
  state.selectionAnchorId = null;
  const wecHierNodes = collapseAllActiveHierarchy();
  $('insp-level-box').hidden = true;
  state.dock.hasAnim = true;
  $('anim-deck-m3a').hidden = false;
  const profileId = item.actorInfo?.action_timeline_profile;
  const actorType = String(item.actorInfo?.game_actor_type ?? '');
  const profile = state.moduleCtx?.config?.models?.action_timeline_profiles?.[profileId];
  const actorProfile = profile?.actor_types?.[actorType];
  let options = [];
  if (actorProfile && state.session?.summary?.region === profile.region) {
    try {
      const scripts = await state.session.listActionScripts(profileId, actorType);
      const selectorStates = listActionTimelineStates(profile, actorType, scripts);
      options = [
        ...selectorStates.map((preset) => ({ ...preset, id: `selector:${preset.id}` })),
        ...scripts.map((script) => ({
          id: `script:${script.actionId}`,
          kind: 'script',
          actionId: script.actionId,
          script,
          durationTicks: script.durationTicks,
        })),
      ];
    } catch (err) {
      showBanner(`${t('status.errorPrefix')} ${err.message}`, 'warn');
    }
  }
  const defaultState = options.find((preset) => preset.id === `selector:${profile?.default_preview_state}`)
    || options[0];
  state.actionTimeline = defaultState ? {
    profile,
    actorType,
    options,
    selectedId: defaultState.id,
    tick: 0,
    timer: 0,
  } : null;
  state.dock.hasTimeline = Boolean(state.actionTimeline);
  syncDockUI({ preferredTab: 'anim', autoExpand: true });
  requestAnimationFrame(() => {
    updateCenterSafeInsets();
    viewport.resize();
    viewport.fitCamera();
  });
  window.setTimeout(() => {
    if (state.centerTab === 'scene3d' && state.sceneMode === '3d') {
      updateCenterSafeInsets();
      viewport.resize();
      viewport.fitCamera();
    }
  }, 120);
  configureAnimControls(st.parsed.nFrames, st.parsed.playback);
  $('anim-toggle').textContent = t('insp.pause');
  fillSelect($('m3a-eyes'), st.eyeTrack ? st.eyeTrack.nFrames : 0);
  fillSelect($('m3a-mouth'), st.mouthTrack ? st.mouthTrack.nFrames : 0);
  const exprWrap = $('m3a-expression-wrap');
  const exprSelect = $('m3a-expression');
  const exprTable = state.session?.getActorExpressions?.(item);
  if (exprWrap && exprSelect) {
    exprSelect.replaceChildren();
    if (exprTable?.entries?.length) {
      const defOpt = document.createElement('option');
      defOpt.value = '';
      defOpt.textContent = t('insp.expressionAuto');
      exprSelect.appendChild(defOpt);
      for (const entry of exprTable.entries) {
        const opt = document.createElement('option');
        opt.value = String(entry.index);
        opt.textContent = entry.label;
        exprSelect.appendChild(opt);
      }
      exprSelect.value = '';
      exprSelect.disabled = false;
      exprWrap.hidden = false;
    } else {
      exprSelect.disabled = true;
      exprWrap.hidden = true;
    }
  }
  renderM3ATrackControls(st.materialTracks);
  $('m3a-autoblink').disabled = !st.eyeTrack;
  $('m3a-autoblink').checked = Boolean(st.eyeTrack && st.autoBlink);
  state.rootSelectionRows = [
    ['Type', '.M3D (bone-major)'],
    ['Actor', item.label],
    ['Frames', String(st.parsed.nFrames)],
    ['Bones', String(st.parsed.nMats)],
    ['TRIS / QUAD', `${st.parsed.tris} / ${st.parsed.quads}`],
    ['Eyes M3A', item.actorInfo?.eyes_m3a || '—'],
    ['Mouth M3A', item.actorInfo?.mouth_m3a || '—'],
    ['Other M3A tracks', st.materialTracks.map((track) => track.label || track.id).join(', ') || '—'],
  ];
  setKv($('insp-selection'), state.rootSelectionRows);
  viewport.setHighlightedObject(null);
  syncPageMeta(state.selectedLabel, 'anim3d');
  syncSlideHudKv();
  pipController.syncTitles();
  renderHierarchy();
  if (state.actionTimeline) renderActionTimeline();
}

async function selectWec(entry, roomIndex) {
  const levelLabel = String(entry?.name || 'level').replace(/\.WEC$/i, '');
  const progressId = beginHeaderProgress('progress.loadAsset', levelLabel);
  let info = null;
  try {
    info = await viewport.showWec(entry, roomIndex, {
      onProgress: (done, total) => {
        updateHeaderProgress(progressId, 'progress.loadAsset', `${levelLabel} (${done}/${total})`);
      },
    });
  } finally {
    endHeaderProgress(progressId);
  }
  if (!info) return;
  state.selectedLabel = info.room ? info.room.shell : (info.wec.level || 'level');
  state.selectedNodeId = null;
  state.selectedNodeIds.clear();
  state.selectionAnchorId = null;
  collapseAllActiveHierarchy();
  state.dock.hasAnim = viewport.activeS3DAnimations.length > 0;
  state.dock.hasTimeline = false;
  resetActionTimeline();
  $('anim-deck-m3a').hidden = true;
  if (state.dock.hasAnim) {
    const frameCount = Math.max(...viewport.activeS3DAnimations.map(track => track.nFrames));
    configureAnimControls(frameCount);
    $('anim-toggle').textContent = t('insp.pause');
  }
  syncDockUI({
    preferredTab: state.dock.hasAnim ? 'anim' : null,
    autoExpand: state.dock.hasAnim,
  });
  $('insp-level-box').hidden = false;
  state.rootSelectionRows = [
    ['Type', '.WEC'],
    ['Level', info.wec.level],
    ['Room', info.room ? info.room.shell : t('view.roomAll')],
  ];
  setKv($('insp-selection'), state.rootSelectionRows);
  viewport.setHighlightedObject(null);
  setKv($('insp-level'), [
    [t('insp.floorplan'), info.usedPortals ? 'Portal BFS + AABB' : (info.room ? 'Single room' : 'Synthetic grid')],
    [t('insp.rooms'), String(info.wec.rooms.length)],
    [t('insp.portals'), String(info.totalPortals)],
    [t('insp.props'), String(info.room ? info.room.props.length : info.wec.rooms.reduce((s, r) => s + r.props.length, 0))],
  ]);
  syncPageMeta(state.selectedLabel, 'level');
  syncSlideHudKv();
  pipController.syncTitles();
  renderHierarchy();
}

function syncLightboxSpriteControls(spriteState) {
  const bar = $('img-modal-anim-bar');
  if (!bar) return;
  const active = Boolean(spriteState && spriteState.frameCount > 1);
  bar.hidden = !active;
  if (!active) return;
  const toggleBtn = $('img-modal-anim-toggle');
  const iconUse = $('img-modal-anim-icon')?.querySelector('use');
  const counter = $('img-modal-anim-counter');
  if (iconUse) iconUse.setAttribute('href', spriteState.playing ? '#i-pause' : '#i-play');
  if (toggleBtn) {
    const lbl = spriteState.playing ? t('insp.pause') : t('insp.play');
    toggleBtn.title = lbl;
    toggleBtn.setAttribute('aria-label', lbl);
  }
  if (counter) {
    counter.textContent = `${spriteState.frameIdx + 1} / ${spriteState.frameCount}`;
  }
}

function ensureViewport2D() {
  if (viewport2D) return viewport2D;
  viewport2D = new RdkViewport2D($('img-modal-stage'), {
    transparentBackground: true,
    onSpriteFrameChange: syncLightboxSpriteControls,
    onPixelReadout: (px) => {
      const el = $('img-modal-pixel-info');
      if (!el) return;
      if (!px) {
        el.textContent = t('img.pixelHint');
        return;
      }
      el.innerHTML = '';
      const sw = document.createElement('span');
      sw.className = 'px-swatch';
      sw.style.backgroundColor = `rgba(${px.r}, ${px.g}, ${px.b}, ${(px.a / 255).toFixed(2)})`;
      const txt = document.createElement('span');
      txt.textContent = `(${px.x}, ${px.y}) · ${px.hex} · rgba(${px.r}, ${px.g}, ${px.b}, ${px.a})`;
      el.append(sw, txt);
    },
    onZoomChange: (mode) => {
      document.querySelectorAll('#img-modal [data-zoom]').forEach((b) => {
        b.classList.toggle('active', b.dataset.zoom === mode);
      });
    },
  });
  return viewport2D;
}

function syncLightboxClutControls(item) {
  const bar = $('img-modal-clut-bar');
  if (!bar) return;
  const count = Number(item?.clutCount || 0);
  const active = count > 1 && typeof item?.renderClut === 'function';
  bar.hidden = !active;
  if (!active) return;
  const idx = Math.max(0, Math.min(count - 1, Number(item.clutIndex || 0)));
  state.lightbox.clutIndex = idx;
  const counter = $('img-modal-clut-counter');
  if (counter) counter.textContent = `CLUT ${idx} / ${count - 1}`;
}

function stepLightboxClut(delta) {
  const item = state.lightbox.item;
  const count = Number(item?.clutCount || 0);
  if (count <= 1 || typeof item?.renderClut !== 'function') return;
  const cur = Number.isInteger(state.lightbox.clutIndex) ? state.lightbox.clutIndex : Number(item.clutIndex || 0);
  const next = (cur + delta + count) % count;
  const rendered = item.renderClut(next);
  if (!rendered?.canvas) return;
  state.lightbox.clutIndex = next;
  item.clutIndex = next;
  const counter = $('img-modal-clut-counter');
  if (counter) counter.textContent = `CLUT ${next} / ${count - 1}`;
  ensureViewport2D().setImage(rendered.canvas);
}

function syncLightboxNav() {
  const { list, index } = state.lightbox;
  const hasList = Array.isArray(list) && list.length > 1 && index >= 0;
  $('img-modal-prev').disabled = !hasList;
  $('img-modal-next').disabled = !hasList;
  $('img-modal-counter').textContent = hasList ? `${index + 1} / ${list.length}` : '';
}

async function openImageLightbox(item, nav = null) {
  if (!item) return;
  if (!item.canvas && !item.spriteAnim?.frames?.length) {
    if (typeof item.getThumbnail === 'function') {
      const res = await item.getThumbnail();
      if (res && !item.canvas && typeof res.getContext === 'function') item.canvas = res;
    } else if (item.dataUrl) {
      const cvs = await new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          const c = document.createElement('canvas');
          c.width = img.naturalWidth || img.width || 256;
          c.height = img.naturalHeight || img.height || 256;
          c.getContext('2d').drawImage(img, 0, 0);
          resolve(c);
        };
        img.onerror = () => resolve(null);
        img.src = item.dataUrl;
      });
      if (cvs) item.canvas = cvs;
    }
  }
  if (!item?.canvas && !item?.spriteAnim?.frames?.length) return;
  const list = Array.isArray(nav?.list) && nav.list.length ? nav.list : [item];
  const index = Number.isInteger(nav?.index) && nav.index >= 0 ? nav.index : list.indexOf(item);
  state.lightbox.item = item;
  state.lightbox.list = list;
  state.lightbox.index = index >= 0 ? index : 0;
  state.lightbox.zoom = 'fit';

  const dims = item.canvas
    ? `${item.canvas.width}×${item.canvas.height}`
    : `${item.spriteAnim.frames[0].w}×${item.spriteAnim.frames[0].h}`;
  $('img-modal-title').textContent = item.name || 'Image';
  $('img-modal-meta').textContent = `${dims}${item.meta ? ` · ${item.meta}` : ''}`;
  $('img-modal-pixel-info').textContent = t('img.pixelHint');
  syncLightboxNav();
  syncLightboxClutControls(item);

  // Open modal BEFORE fitting so stage clientWidth/clientHeight are measured accurately
  $('img-modal').classList.add('open');
  const vp = ensureViewport2D();
  vp.setPixelated(state.lightbox.pixelated);
  if (item.spriteAnim?.frames?.length > 1) {
    vp.setSpriteAnimation(item.spriteAnim, { autoPlay: true });
  } else {
    syncLightboxSpriteControls(null);
    const initialCanvas = (item.clutCount > 1 && typeof item.renderClut === 'function' && item.clutIndex > 0)
      ? (item.renderClut(item.clutIndex)?.canvas || item.canvas)
      : item.canvas;
    vp.setImage(initialCanvas);
  }
  setScene2DItem(item);
  syncPageMeta(item.name || 'Image', 'image');
}

function closeImageLightbox() {
  viewport2D?.clearSpriteAnimation();
  syncLightboxSpriteControls(null);
  syncLightboxClutControls(null);
  $('img-modal').classList.remove('open');
}

function stepLightbox(delta) {
  const { list, index } = state.lightbox;
  if (!Array.isArray(list) || list.length <= 1) return;
  const nextIdx = (index + delta + list.length) % list.length;
  openImageLightbox(list[nextIdx], { list, index: nextIdx });
}

function sanitizeFilename(name, ext) {
  const base = String(name || 'asset').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'asset';
  return base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}`;
}

function ensureSceneViewport2D() {
  if (sceneViewport2D) return sceneViewport2D;
  const stage = $('vp-scene2d-stage');
  if (!stage) return null;
  sceneViewport2D = new RdkViewport2D(stage, {
    transparentBackground: true,
    onPixelReadout: (px) => {
      const el = $('vp-scene2d-pixel');
      if (!el) return;
      if (!px) {
        el.textContent = t('img.pixelHint');
        return;
      }
      el.innerHTML = '';
      const sw = document.createElement('span');
      sw.className = 'px-swatch';
      sw.style.backgroundColor = `rgba(${px.r}, ${px.g}, ${px.b}, ${(px.a / 255).toFixed(2)})`;
      const txt = document.createElement('span');
      txt.textContent = `(${px.x}, ${px.y}) · ${px.hex} · rgba(${px.r}, ${px.g}, ${px.b}, ${px.a})`;
      el.append(sw, txt);
    },
    onZoomChange: (mode) => {
      document.querySelectorAll('[data-scene2d-zoom]').forEach((b) => {
        b.classList.toggle('active', b.dataset.scene2dZoom === mode);
      });
    },
  });
  sceneViewport2D.setPixelated(state.scene2DPixelated);
  return sceneViewport2D;
}

function setScene2DItem(item) {
  state.scene2DItem = item || null;
  const emptyEl = $('vp-scene2d-empty');
  const modalBtn = $('btn-scene2d-modal');
  const hasItem = Boolean(item?.canvas || item?.spriteAnim?.frames?.length);
  if (emptyEl) emptyEl.hidden = hasItem;
  if (modalBtn) modalBtn.disabled = !hasItem;
  if (!hasItem) {
    if (sceneViewport2D) sceneViewport2D.setImage(null);
    return;
  }
  if (state.sceneMode === '2d' || sceneViewport2D) {
    const vp = ensureSceneViewport2D();
    if (!vp) return;
    vp.setPixelated(state.scene2DPixelated);
    if (item.spriteAnim?.frames?.length > 1) {
      vp.setSpriteAnimation(item.spriteAnim, { autoPlay: true });
    } else {
      const initialCanvas = (item.clutCount > 1 && typeof item.renderClut === 'function' && item.clutIndex > 0)
        ? (item.renderClut(item.clutIndex)?.canvas || item.canvas)
        : item.canvas;
      vp.setImage(initialCanvas);
    }
  }
}

function setSceneMode(mode) {
  const next = mode === '2d' ? '2d' : '3d';
  state.sceneMode = next;
  const panel = $('view-scene3d');
  if (panel) panel.dataset.sceneMode = next;
  const mount3d = $('vp-mount');
  const mount2d = $('vp-mount-2d');
  if (mount3d) mount3d.hidden = next !== '3d';
  if (mount2d) mount2d.hidden = next !== '2d';
  document.querySelectorAll('[data-scene-mode-btn]').forEach((b) => {
    b.classList.toggle('active', b.dataset.sceneModeBtn === next);
  });
  if (next === '2d') {
    const vp = ensureSceneViewport2D();
    if (state.scene2DItem) {
      setScene2DItem(state.scene2DItem);
    }
    requestAnimationFrame(() => vp?.fit());
  } else {
    requestAnimationFrame(() => viewport.resize());
  }
}

function syncGameCanvasSize() {
  const canvas = $('game-canvas');
  const frame = $('game-frame');
  if (!canvas || !frame) return;
  const w = Math.max(1, Math.round(frame.clientWidth));
  const h = Math.max(1, Math.round(frame.clientHeight));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const bw = Math.round(w * dpr);
  const bh = Math.round(h * dpr);
  if (canvas.width !== bw || canvas.height !== bh) {
    canvas.width = bw;
    canvas.height = bh;
  }
}

function setSceneAspect(aspect) {
  const next = SCENE_ASPECT_MODES.includes(aspect) ? aspect : 'free';
  state.sceneAspect = next;
  try { localStorage.setItem(SCENE_ASPECT_KEY, next); } catch {}
  const sceneStage = $('scene-frame-stage');
  const gameStage = $('game-frame-stage');
  if (sceneStage) sceneStage.dataset.aspect = next;
  if (gameStage) gameStage.dataset.aspect = next;
  document.querySelectorAll('[data-scene-aspect-btn]').forEach((b) => {
    b.classList.toggle('active', b.dataset.sceneAspectBtn === next);
  });
  requestAnimationFrame(() => {
    if (state.centerTab === 'scene3d') {
      if (state.sceneMode === '2d') sceneViewport2D?.fit();
      else {
        viewport.resize();
        requestAnimationFrame(() => viewport.fitCamera());
      }
    } else if (state.centerTab === 'game') {
      syncGameCanvasSize();
    }
  });
}

async function switchCenterTab(tab) {
  if (tab === 'images2d') {
    await switchCenterTab('scene3d');
    setSceneMode('2d');
    if (state.session && !state.scene2DItem) await openDockTab('assets');
    return;
  }
  state.centerDockTab = null;
  state.centerTab = tab;
  document.body.classList.toggle('view-video-active', tab === 'video');
  if (isCompactViewport() && state.drawerSide !== null) state.drawerSide = null;
  document.querySelectorAll('[data-center-tab]').forEach(b => b.classList.toggle('active', b.dataset.centerTab === tab));
  document.querySelectorAll('.view-panel').forEach(p => p.classList.toggle('active', p.id === `view-${tab}`));
  if (tab !== 'video') {
    const videoStage = $('video-media-stage');
    const hostedVideoSidebar = videoStage?.querySelector('#left-video-sidebar');
    if (hostedVideoSidebar) {
      const anchor = $('left-audio-sidebar') || $('left-hierarchy');
      const leftPane = $('pane-left');
      if (anchor?.parentElement) anchor.after(hostedVideoSidebar);
      else if (leftPane) leftPane.appendChild(hostedVideoSidebar);
    }
    if (document.fullscreenElement === videoStage && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
    videoStage?.classList.remove('is-fullscreen-layout', 'playlist-hidden');
    videoStage?.querySelector('.video-deck')?.classList.remove('is-fullscreen');
  }
  syncLeftPaneContext(tab);
  updatePaneLayout();
  renderSelectionForCurrentTab();
  if (tab === 'scene3d') {
    if (state.sceneMode === '2d') {
      const vp = ensureSceneViewport2D();
      requestAnimationFrame(() => vp?.fit());
    } else {
      viewport.resize();
    }
  }
  if (tab === 'game') {
    requestAnimationFrame(() => syncGameCanvasSize());
  }
  syncDockUI();
  if (tab === 'audio') {
    syncAudioStage();
  }
  if (tab === 'video') {
    state.dock.collapsed = true;
    state.dock.libraryCollapsed = true;
    state.dock.fullscreen = false;
    state.centerDockTab = null;
    syncDockUI();
    await refreshVideoView();
  }
  if (tab === 'reader') {
    renderReaderPanel();
  }
  if (tab === 'meta') {
    renderMetaPanel();
  }
  syncMobileNavActive();
}

function renderCompatEmpty(container, text) {
  const div = document.createElement('div');
  div.className = 'compat-empty';
  div.textContent = text;
  container.appendChild(div);
}

function renderCompatibilityModal(cat) {
  const gamesList = $('compat-games-list');
  const modsList = $('compat-modules-list');
  gamesList.innerHTML = '';
  modsList.innerHTML = '';

  const experimentalParserIds = new Set(cat.parsers.filter((parser) => parser.experimental).map((parser) => parser.id));
  const games = cat.games.filter((game) =>
    (state.showExperimentalPlotTools || !game.experimental_ui) &&
    (state.allowExperimentalModules || (!game.experimental && !experimentalParserIds.has(game.parser_id)))
  );
  const parsers = cat.parsers.filter((parser) =>
    (state.showExperimentalPlotTools || !parser.experimental_ui) &&
    (state.allowExperimentalModules || !parser.experimental)
  );
  const parserIds = new Set(parsers.map(p => p.id));
  $('compat-games-count').textContent = String(games.length);
  $('compat-modules-count').textContent = String(parsers.length);
  $('compat-experimental-note').hidden = state.showExperimentalPlotTools;
  $('compat-module-experimental-note').hidden = state.allowExperimentalModules;
  $('compat-status').textContent = cat.configsError || cat.parsersError
    ? t('compat.catalogUnavailable')
    : t('compat.catalogReady');

  if (cat.configsError) {
    renderCompatEmpty(gamesList, t('compat.catalogUnavailable'));
  } else if (!games.length) {
    renderCompatEmpty(gamesList, t('compat.emptyGames'));
  } else {
    for (const g of games) {
      const row = document.createElement('div');
      row.className = 'compat-row';

      const top = document.createElement('div');
      top.className = 'compat-row-top';
      const title = document.createElement('span');
      title.className = 'compat-row-title';
      title.textContent = g.version ? `${g.title} · v${g.version}` : g.title;

      const badges = document.createElement('div');
      badges.className = 'compat-badges';
      const plat = document.createElement('span');
      plat.textContent = `${g.platform.toUpperCase()} · v${g.schema_version || 3}`;
      const sep = document.createElement('span');
      sep.textContent = '·';
      const ready = parserIds.has(g.parser_id);
      const match = document.createElement('span');
      match.className = ready ? 'state-ok' : 'state-warn';
      match.textContent = ready ? t('compat.parserReady') : t('compat.parserMissing');
      badges.append(plat, sep, match);
      top.append(title, badges);

      const regionsText = Object.entries(g.regions || {}).map(([r, exe]) => `${r}: ${exe}`).join(' | ')
        || Object.keys(g.editions || {}).join(', ')
        || '—';
      const meta = document.createElement('div');
      meta.className = 'compat-row-meta';
      meta.textContent = `${regionsText} · parser: ${g.parser_id || '—'} · ${g.runtime || 'js-esm'}`;
      row.append(top, meta);

      const detailsParts = [];
      const credits = [g.developer, g.publisher, g.author].filter(Boolean).join(' / ');
      if (credits) detailsParts.push(credits);
      if (g.engine) detailsParts.push(`engine: ${g.engine.name || g.engine.id}`);
      if (g.middleware?.length) detailsParts.push(`mw: ${g.middleware.join(', ')}`);
      if (g.integrity?.config_sha256) detailsParts.push(`cfg sha256: ${String(g.integrity.config_sha256).slice(0, 12)}…`);
      if (g.integrity?.parser_sha256) detailsParts.push(`parser sha256: ${String(g.integrity.parser_sha256).slice(0, 12)}…`);
      if (detailsParts.length) {
        const subMeta = document.createElement('div');
        subMeta.className = 'compat-row-submeta';
        subMeta.textContent = detailsParts.join(' · ');
        row.appendChild(subMeta);
      }
      if (g.description) {
        const desc = document.createElement('div');
        desc.className = 'compat-row-desc';
        desc.textContent = g.description;
        row.appendChild(desc);
      }

      if (g.readme_url) {
        try {
          const safeUrl = new URL(g.readme_url);
          if (['https:', 'http:'].includes(safeUrl.protocol)) {
            const a = document.createElement('a');
            a.className = 'compat-link';
            a.href = safeUrl.href;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.textContent = t('compat.readme');
            row.appendChild(a);
          }
        } catch {
          // Ignore malformed readme_url
        }
      }
      gamesList.appendChild(row);
    }
  }

  if (cat.parsersError) {
    renderCompatEmpty(modsList, t('compat.catalogUnavailable'));
  } else if (!parsers.length) {
    renderCompatEmpty(modsList, t('compat.emptyModules'));
  } else {
    for (const p of parsers) {
      const matchedGames = games.filter(g => g.parser_id === p.id);
      const row = document.createElement('div');
      row.className = 'compat-row';

      const top = document.createElement('div');
      top.className = 'compat-row-top';
      const title = document.createElement('span');
      title.className = 'compat-row-title';
      title.textContent = `${p.id} @ ${p.version}`;

      const badges = document.createElement('div');
      badges.className = 'compat-badges';
      const metaTxt = document.createElement('span');
      metaTxt.textContent = `${p.platform.toUpperCase()} · ${p.runtime} · `;
      const cnt = document.createElement('span');
      if (matchedGames.length) cnt.className = 'state-ok';
      cnt.textContent = `${matchedGames.length} ${t('compat.gamesCount')}`;
      badges.append(metaTxt, cnt);
      top.append(title, badges);

      const gameTitles = matchedGames.map(g => g.title).join(', ');
      const meta = document.createElement('div');
      meta.className = 'compat-row-meta';
      meta.textContent = gameTitles ? `${p.module} · ${gameTitles}` : p.module;
      row.append(top, meta);

      const modSubParts = [];
      if (p.sha256) modSubParts.push(`sha256: ${p.sha256.slice(0, 12)}…`);
      if (p.capabilities?.length) modSubParts.push(p.capabilities.join(', '));
      if (modSubParts.length) {
        const subMeta = document.createElement('div');
        subMeta.className = 'compat-row-submeta';
        subMeta.textContent = modSubParts.join(' · ');
        row.appendChild(subMeta);
      }
      modsList.appendChild(row);
    }
  }
}

function renderSessionInspector(session) {
  const summary = session?.summary || {};
  if (session?.caps?.plotsuite) {
    if (!state.showExperimentalPlotTools) {
      setKv($('insp-session'), [
        ['Transcript sequences', String(summary.transcriptCount ?? 0)],
      ]);
      return;
    }
    setKv($('insp-session'), [
      ['Format', summary.sourceKind || 'plotsuite'],
      ['Boards', String(summary.boardCount ?? 0)],
      ['Transcripts', String(summary.transcriptCount ?? 0)],
      ['Notes', String(summary.noteCount ?? 0)],
      ['Theme', summary.activeThemeId || '—'],
      ['Parser', state.moduleCtx.plugin.id],
      ['Runtime', state.moduleCtx.runtime],
      ['Role', session.caps?.plotEditor ? t('insp.rolePlot') : t('insp.rolePlay')],
    ]);
    return;
  }
  if (!session) {
    setKv($('insp-session'), []);
    return;
  }
  const build = summary.build;
  const wecUnreferencedCount = summary.wecUnreferencedS3DCount ?? summary.unusedS3DCount ?? 0;
  const buildLabel = build
    ? [build.label, build.type, build.date]
      .filter((value) => typeof value === 'string' && value.trim())
      .join(' · ') || (typeof build.id === 'string' && build.id.trim() ? build.id : '—')
    : null;
  const sessionRows = [
    ['EXE', summary.exe || '—'],
    ['Region', summary.region || '—'],
    ['Entries', String(summary.entryCount ?? 0)],
    ['.S3D', [
      wecUnreferencedCount
        ? `${summary.s3dCount ?? 0} (${wecUnreferencedCount} not referenced by WEC)`
        : String(summary.s3dCount ?? 0),
      summary.packedS3DCount ? `+ ${summary.packedS3DCount} packed` : '',
    ].filter(Boolean).join(' ')],
    ['.M3D', String(summary.m3dCount ?? 0)],
    ['.WEC', String(summary.wecCount ?? 0)],
    ['Parser', state.moduleCtx.plugin.id],
    ['Runtime', state.moduleCtx.runtime],
    ['Role', t('insp.rolePlay')],
  ];
  if (buildLabel !== null) sessionRows.splice(2, 0, [t('insp.build'), buildLabel]);
  setKv($('insp-session'), sessionRows);
}

async function openCompatModal(forceRefresh = false) {
  $('compat-modal').classList.add('open');
  if (state.compatCatalog && !forceRefresh) {
    renderCompatibilityModal(state.compatCatalog);
    return;
  }
  $('compat-status').textContent = t('compat.loading');
  $('compat-games-list').innerHTML = '';
  $('compat-modules-list').innerHTML = '';
  $('compat-refresh').disabled = true;
  const progressId = beginHeaderProgress('compat.loading');
  try {
    state.compatCatalog = await loadCompatibilityCatalog(state.configsIndexUrl, state.parsersBaseUrl, {
      cacheBust: Boolean(forceRefresh),
    });
    populatePresetModal();
    renderCompatibilityModal(state.compatCatalog);
    renderRuntimeSummary();
  } finally {
    $('compat-refresh').disabled = false;
    endHeaderProgress(progressId);
  }
}

function isHttpRemoteUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

function resolveShareTarget(overrideType = null) {
  let type = overrideType;
  if (!type) {
    if (state.centerTab === 'images2d' || (state.centerTab === 'scene3d' && state.sceneMode === '2d')) type = '2d';
    else if (state.centerTab === 'audio') type = 'audio';
    else if (state.centerTab === 'reader') type = 'reader';
    else type = '3d';
  }
  if (type === 'reader') {
    const hidePlotContext = !state.showExperimentalPlotTools && isPlotModuleContext(state.moduleCtx);
    const title = hidePlotContext ? '' : (state.session?.summary?.title || state.moduleCtx?.config?.title || '');
    const readerEl = $('reader-container');
    const board = hidePlotContext ? '' : (readerEl?.dataset.boardId || '');
    const teleprompter = readerEl?.dataset.readerMode === 'teleprompter';
    return { type: 'reader', asset: title, label: title || t('tab.reader'), board, teleprompter };
  }
  if (type === '2d') {
    const name = state.scene2DItem?.name || state.lightbox.item?.name || '';
    return { type: '2d', asset: name, label: name || t('tab.images2d') };
  }
  if (type === 'audio') {
    const activeTrack = audioDeck.activeTrack;
    const title = activeTrack?.title || '';
    const isXa = String(activeTrack?.id || '').startsWith('xa:');
    const xaTracks = isXa ? audioDeck.tracks.filter((track) => String(track.id || '').startsWith('xa:')) : [];
    const activeIndex = isXa ? xaTracks.findIndex((track) => track.id === activeTrack.id) : 0;
    return {
      type: 'audio',
      asset: isXa ? '' : title,
      label: title || t('tab.audio'),
      audioSource: isXa ? 'xa' : 'auto',
      audioTrackIndex: Math.max(0, activeIndex),
    };
  }
  const label = state.selectedLabel && state.selectedLabel !== 'scene' ? state.selectedLabel : '';
  const exprRaw = $('m3a-expression')?.value;
  const expression = (exprRaw !== undefined && exprRaw !== '' && Number.isInteger(Number(exprRaw)))
    ? Number(exprRaw)
    : null;
  return { type: '3d', asset: label, label: label || t('tab.scene3d'), expression };
}

function resolveShareModuleRefs() {
  const ctx = state.moduleCtx;
  if (!ctx) return { presetId: '', configUrl: '', parserUrl: '', isLocal: false };
  const cfgUrl = String(ctx.configUrl || '');
  const parserUrl = String(ctx.parserUrl || '');
  const matched = state.presets.find((p) => p.config_url && p.config_url === cfgUrl);
  if (matched) return { presetId: matched.id, configUrl: '', parserUrl: '', isLocal: false };
  if (isHttpRemoteUrl(cfgUrl)) {
    return {
      presetId: '',
      configUrl: cfgUrl,
      parserUrl: isHttpRemoteUrl(parserUrl) ? parserUrl : '',
      isLocal: false,
    };
  }
  return { presetId: '', configUrl: '', parserUrl: '', isLocal: true };
}

function updateShareOutputs() {
  const {
    type,
    asset,
    label,
    audioSource = 'auto',
    audioTrackIndex = 0,
    expression = null,
    board = '',
    teleprompter = false,
  } = state.shareTarget;
  const is3d = type === '3d';
  $('share-mode-wrap').hidden = !is3d;
  $('share-bg-wrap').hidden = !is3d;
  $('share-renderer-wrap').hidden = !is3d;

  const uiMode = $('share-ui').value;
  const openCheckbox = $('share-open-btn');
  const allowOpenControl = uiMode !== 'none';
  openCheckbox.disabled = !allowOpenControl;
  const showOpen = allowOpenControl && openCheckbox.checked;
  $('share-open-url-wrap').hidden = !showOpen;

  const refs = resolveShareModuleRefs();
  $('share-local-warn').hidden = !refs.isLocal;
  $('share-meta-line').textContent = `${t('share.viewer')}: ${type.toUpperCase()} · ${label || asset || '—'}`;
  const isExperimental = Boolean(state.moduleCtx?.config?.experimental || state.moduleCtx?.parserExperimental);

  const embedUrl = buildEmbedUrl({
    presetId: refs.presetId,
    configUrl: refs.configUrl,
    parserUrl: refs.parserUrl,
    fileUrl: $('share-file-url').value.trim(),
    asset,
    type,
    mode: is3d ? $('share-mode').value : '',
    backdrop: is3d ? $('share-bg').value : '',
    renderer: is3d ? $('share-renderer').value : '',
    ui: uiMode,
    showOpen: allowOpenControl ? showOpen : true,
    openUrl: showOpen ? $('share-open-url').value.trim() : '',
    autoplay: false,
    audioSource,
    audioTrackIndex,
    backgroundMode: $('share-background-mode').value,
    pip: $('share-pip-mode').checked,
    expression,
    experimental: isExperimental,
    board,
    teleprompter,
  });

  const height = type === '2d' ? 380 : 420;
  const title = `RDK.PG · ${label || asset || type.toUpperCase()}`;
  $('share-direct-url').value = embedUrl;
  $('share-iframe-code').value = buildIframeSnippet(embedUrl, { title, width: '100%', height });
}

function openShareModal(overrideType = null) {
  state.shareTarget = resolveShareTarget(overrideType);
  const activeModeBtn = document.querySelector('[data-render-mode].active');
  if (activeModeBtn?.dataset.renderMode) $('share-mode').value = activeModeBtn.dataset.renderMode;
  $('share-renderer').value = viewport.backend === 'WebGPU' ? 'webgpu' : 'webgl2';
  const viewportBackdrop = $('opt-backdrop')?.value;
  if (viewportBackdrop) {
    $('share-bg').value = viewportBackdrop === 'auto'
      ? getEffectiveAutoBackdrop()
      : viewportBackdrop;
  }
  const fallbackFileUrl = state.remoteFileUrl || embedParams.fileUrl;
  if (!$('share-file-url').value.trim() && fallbackFileUrl) {
    $('share-file-url').value = fallbackFileUrl;
  }
  updateShareOutputs();
  $('share-modal').classList.add('open');
}

async function copyShareText(textareaEl) {
  const text = textareaEl?.value || '';
  if (!text) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      textareaEl.focus();
      textareaEl.select();
      document.execCommand('copy');
    }
    showBanner(t('share.copied'), 'info');
  } catch {
    try {
      textareaEl.focus();
      textareaEl.select();
      const ok = document.execCommand('copy');
      showBanner(ok ? t('share.copied') : t('share.copyFail'), ok ? 'info' : 'warn');
    } catch {
      showBanner(t('share.copyFail'), 'warn');
    }
  }
}

function wireEvents() {
  initBrandTitleRail();
  $('status-banner-close').addEventListener('click', hideBanner);
  $('btn-toggle-left').addEventListener('click', () => {
    state.leftOpen = !state.leftOpen;
    state.dock.savedLeftOpen = null;
    updatePaneLayout();
  });
  window.addEventListener('rdk-pg:toggle-left-pane', () => {
    state.leftOpen = !state.leftOpen;
    state.dock.savedLeftOpen = null;
    updatePaneLayout();
  });
  $('btn-toggle-bottom').addEventListener('click', () => {
    const avail = getDockAvailability();
    const rightKeys = getDockKeysInSlot('rightBottom').filter((k) => avail[k]);
    const leftKeys = getDockKeysInSlot('leftBottom').filter((k) => avail[k]);
    if (rightKeys.length) {
      openDockTab(state.dock.rightTab && rightKeys.includes(state.dock.rightTab) ? state.dock.rightTab : rightKeys[0], { toggle: true });
    } else if (leftKeys.length) {
      openDockTab(state.dock.leftTab && leftKeys.includes(state.dock.leftTab) ? state.dock.leftTab : leftKeys[0], { toggle: true });
    } else {
      state.dock.pinned = true;
      openDockTab('assets');
    }
  });
  $('btn-toggle-right').addEventListener('click', () => {
    state.rightOpen = !state.rightOpen;
    state.dock.savedRightOpen = null;
    updatePaneLayout();
  });
  $('btn-adaptive-open-left').addEventListener('click', () => {
    state.leftOpen = true;
    updatePaneLayout();
  });
  $('btn-adaptive-open-right').addEventListener('click', () => {
    state.rightOpen = true;
    updatePaneLayout();
  });
  $('btn-reopen-tools')?.addEventListener('click', () => {
    const avail = getDockAvailability();
    const keys = getDockKeysInSlot('leftBottom').filter((k) => avail[k]);
    if (!keys.length) return;
    openDockTab(keys.includes(state.dock.leftTab) ? state.dock.leftTab : keys[0]);
  });
  $('btn-reopen-library')?.addEventListener('click', () => {
    const avail = getDockAvailability();
    const keys = getDockKeysInSlot('rightBottom').filter((k) => avail[k]);
    if (!keys.length) return;
    openDockTab(keys.includes(state.dock.rightTab) ? state.dock.rightTab : keys[0]);
  });
  $('btn-close-left').addEventListener('click', () => {
    state.leftOpen = false;
    updatePaneLayout();
  });
  $('btn-close-right').addEventListener('click', () => {
    state.rightOpen = false;
    updatePaneLayout();
  });
  $('drawer-backdrop').addEventListener('click', closeDrawers);

  document.querySelectorAll('#mobile-nav [data-mobile-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const act = btn.dataset.mobileAction;
      if (act === 'left') {
        state.leftOpen = !state.leftOpen;
        updatePaneLayout();
      } else if (act === 'right') {
        state.rightOpen = !state.rightOpen;
        updatePaneLayout();
      } else if (act === 'dock-assets') {
        openDockTab('assets', { toggle: true });
      }
    });
  });

  window.addEventListener('resize', updatePaneLayout);
  document.addEventListener('keydown', (e) => {
    if ($('img-modal').classList.contains('open')) {
      if (e.key === 'ArrowLeft') { e.preventDefault(); stepLightbox(-1); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); stepLightbox(1); return; }
    }
    const tag = (e.target?.tagName || '').toLowerCase();
    const isEditable = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable;
    if (!isEditable && !e.ctrlKey && !e.metaKey && !e.altKey && state.centerTab === 'scene3d' && state.sceneMode === '3d') {
      if (e.key === '1') { viewport.setCameraPreset('front'); return; }
      if (e.key === '2') { viewport.setCameraPreset('side'); return; }
      if (e.key === '3') { viewport.setCameraPreset('top'); return; }
      if (e.key === 'r' || e.key === 'R') { viewport.fitCamera(); return; }
    }
    if (e.key !== 'Escape') return;
    $('module-modal').classList.remove('open');
    $('compat-modal').classList.remove('open');
    closeImageLightbox();
    $('share-modal').classList.remove('open');
    $('pwa-ios-modal').classList.remove('open');
    setOpenDiscTrayOpen(false);
    setBsoTrayOpen(false);
    setHudSlideOpen(false);
    closeDrawers();
  });

  document.querySelectorAll('[data-right-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetTab = btn.dataset.rightTab;
      document.querySelectorAll('[data-right-tab]').forEach(b => b.classList.toggle('active', b === btn));
      document.querySelectorAll('[data-right-pane]').forEach((pane) => {
        const active = pane.dataset.rightPane === targetTab;
        pane.classList.toggle('active', active);
        pane.setAttribute('aria-hidden', String(!active));
      });
    });
  });
  document.querySelectorAll('[data-center-tab]').forEach(btn => btn.addEventListener('click', () => switchCenterTab(btn.dataset.centerTab)));
  document.querySelectorAll('[data-scene-mode-btn]').forEach(btn => btn.addEventListener('click', () => setSceneMode(btn.dataset.sceneModeBtn)));
  document.querySelectorAll('[data-scene-aspect-btn]').forEach(btn => btn.addEventListener('click', () => setSceneAspect(btn.dataset.sceneAspectBtn)));
  document.querySelectorAll('[data-scene2d-zoom]').forEach(btn => btn.addEventListener('click', () => {
    const vp = ensureSceneViewport2D();
    if (!vp) return;
    vp.setZoom(btn.dataset.scene2dZoom || 'fit');
  }));
  $('scene2d-pixel')?.addEventListener('change', (e) => {
    state.scene2DPixelated = Boolean(e.target.checked);
    sceneViewport2D?.setPixelated(state.scene2DPixelated);
  });
  $('btn-scene2d-modal')?.addEventListener('click', () => {
    if (state.scene2DItem) openImageLightbox(state.scene2DItem, state.lightbox.list?.length ? { list: state.lightbox.list, index: state.lightbox.index } : null);
  });
  const gameFrame = $('game-frame');
  if (gameFrame && typeof ResizeObserver === 'function' && !gameCanvasResizeObs) {
    gameCanvasResizeObs = new ResizeObserver(() => {
      if (state.centerTab === 'game') syncGameCanvasSize();
    });
    gameCanvasResizeObs.observe(gameFrame);
  }
  document.querySelectorAll('[data-meta-subtab]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.metaSubTab = btn.dataset.metaSubtab || 'summary';
      renderMetaPanel();
    });
  });
  document.querySelectorAll('[data-render-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-render-mode]').forEach(b => b.classList.toggle('active', b === btn));
      viewport.setRenderMode(btn.dataset.renderMode);
    });
  });
  document.querySelectorAll('[data-cam-preset]').forEach(btn => {
    btn.addEventListener('click', () => viewport.setCameraPreset(btn.dataset.camPreset));
  });
  document.querySelectorAll('[data-asset-filter]').forEach(btn => {
    btn.addEventListener('click', async () => {
      state.assetFilter = btn.dataset.assetFilter;
      if ((state.assetFilter === 'all' || state.assetFilter === 'image') && state.session && !state.assetsImagesLoaded) {
        await ensureUnifiedAssets({ includeImages: true });
      }
      refreshAssetsView();
    });
  });
  document.querySelectorAll('[data-asset-view]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.assetView = btn.dataset.assetView === 'list' ? 'list' : 'grid';
      localStorage.setItem(ASSET_VIEW_KEY, state.assetView);
      refreshAssetsView();
    });
  });
  $('asset-density').addEventListener('input', (e) => {
    const val = Math.max(88, Math.min(240, Number(e.target.value) || 144));
    state.assetDensity = val;
    localStorage.setItem(ASSET_DENSITY_KEY, String(val));
    $('img-grid').style.setProperty('--asset-size', `${val}px`);
  });

  $('btn-theme-toggle').addEventListener('click', () => {
    applyTheme(state.theme === 'light' ? 'dark' : 'light');
  });

  document.querySelectorAll('[data-dock-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetTab = btn.dataset.dockTab;
      if (btn.disabled) return;
      openDockTab(targetTab, { toggle: true });
    });
  });

  $('btn-dock-toggle').addEventListener('click', () => {
    const portrait = isPortraitLayoutViewport();
    const avail = getDockAvailability();
    const keys = (portrait ? ['assets'] : getDockKeysInSlot('rightBottom')).filter((k) => avail[k]);
    if (!keys.length) return;
    if (state.dock.libraryCollapsed) {
      openDockTab(keys.includes(state.dock.rightTab) ? state.dock.rightTab : keys[0]);
    } else {
      if (state.dock.rightTab === 'timeline') stopActionTimelinePlayback();
      if (state.dock.fullscreen) setDockFullscreen(false);
      state.dock.libraryCollapsed = true;
      cancelAssetPreviews($('img-grid'));
      previewRenderer.cancelPending();
      syncDockUI();
    }
  });
  $('btn-tools-dock-toggle').addEventListener('click', toggleToolsDock);
  $('btn-dock-fullscreen').addEventListener('click', () => {
    setDockFullscreen(!state.dock.fullscreen);
  });

  // Universal expand/restore toggle buttons for Tree, Info, and Anim/Timeline (injected via JS to keep index.html < 1000 L).
  const HUD_BEHAVIOR_KEY = 'rdk.pg.hudBehavior';
  const expandedPanels = [];
  const syncPanelExpandBtn = (btn, panel) => {
    const expanded = panel.classList.contains('is-panel-expanded');
    btn.classList.toggle('active', expanded);
    btn.setAttribute('aria-pressed', String(expanded));
    const lbl = t(expanded ? 'dock.exitFullscreen' : 'dock.fullscreen');
    btn.title = lbl;
    btn.setAttribute('aria-label', lbl);
    btn.querySelector('use')?.setAttribute('href', expanded ? '#i-minimize' : '#i-maximize');
  };
  const setPanelExpanded = (panel, btn, next) => {
    const open = Boolean(next);
    if (open) {
      for (const item of expandedPanels) {
        if (item.panel !== panel) {
          item.panel.classList.remove('is-panel-expanded');
          syncPanelExpandBtn(item.btn, item.panel);
        }
      }
      if (state.dock.fullscreen) setDockFullscreen(false);
    }
    panel.classList.toggle('is-panel-expanded', open);
    syncPanelExpandBtn(btn, panel);
  };
  const attachExpandToggle = (panelId, beforeBtnId) => {
    const panel = $(panelId);
    const beforeBtn = $(beforeBtnId);
    if (!panel || !beforeBtn?.parentElement) return;
    const btnId = `${beforeBtnId}-expand`;
    if ($(btnId)) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = btnId;
    btn.className = 'btn compact icon-btn dock-toggle panel-expand-toggle';
    btn.setAttribute('aria-pressed', 'false');
    btn.innerHTML = '<svg class="ic"><use href="#i-maximize"/></svg>';
    beforeBtn.parentElement.insertBefore(btn, beforeBtn);
    expandedPanels.push({ panel, btn });
    syncPanelExpandBtn(btn, panel);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      setPanelExpanded(panel, btn, !panel.classList.contains('is-panel-expanded'));
    });
  };
  attachExpandToggle('pane-left', 'btn-close-left');
  attachExpandToggle('pane-right', 'btn-close-right');
  attachExpandToggle('hud-slot-left-bottom', 'btn-tools-dock-toggle');
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    for (const item of expandedPanels) {
      if (item.panel.classList.contains('is-panel-expanded')) {
        setPanelExpanded(item.panel, item.btn, false);
      }
    }
  });

  // Real HUD behavior toggle ('docked' vs 'free-float' draggable/resizable) separated from visual surface style.
  const applyHudBehavior = (mode, persist = true) => {
    const next = mode === 'free-float' ? 'free-float' : 'docked';
    document.documentElement.dataset.hudBehavior = next;
    if (persist) {
      try { localStorage.setItem(HUD_BEHAVIOR_KEY, next); } catch {}
    }
    if (next !== 'free-float') {
      for (const id of ['pane-left', 'pane-right', 'hud-slot-left-bottom']) {
        const el = $(id);
        if (!el) continue;
        el.classList.remove('is-free-floating', 'is-hud-dragging');
        el.style.left = '';
        el.style.top = '';
        el.style.width = '';
        el.style.height = '';
      }
    }
  };
  const savedHudBehavior = (() => {
    try { return localStorage.getItem(HUD_BEHAVIOR_KEY) || 'docked'; } catch { return 'docked'; }
  })();
  applyHudBehavior(savedHudBehavior, false);
  const surfaceSel = $('opt-layout-surface');
  if (surfaceSel && !$('opt-hud-behavior')) {
    const row = document.createElement('label');
    row.className = 'kv';
    const k = document.createElement('span');
    k.className = 'k';
    k.textContent = 'HUD';
    const sel = document.createElement('select');
    sel.id = 'opt-hud-behavior';
    sel.className = 'select compact';
    for (const [val, label] of [['docked', 'Docked (grid)'], ['free-float', 'Floating (drag/resize)']]) {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = label;
      sel.appendChild(o);
    }
    sel.value = savedHudBehavior === 'free-float' ? 'free-float' : 'docked';
    sel.addEventListener('change', (e) => applyHudBehavior(e.target.value, true));
    row.append(k, sel);
    surfaceSel.closest('label')?.after(row);
  }
  const makePanelFreeDraggable = (panelId, handleSelector) => {
    const panel = $(panelId);
    const handle = panel?.querySelector(handleSelector);
    if (!panel || !handle) return;
    let dragging = false;
    let sx = 0;
    let sy = 0;
    let ol = 0;
    let ot = 0;
    handle.addEventListener('dblclick', (e) => {
      if (e.target.closest('button, input, select')) return;
      if (document.documentElement.dataset.hudBehavior !== 'free-float') return;
      panel.classList.remove('is-free-floating');
      panel.style.left = '';
      panel.style.top = '';
      panel.style.width = '';
      panel.style.height = '';
    });
    handle.addEventListener('pointerdown', (e) => {
      if (document.documentElement.dataset.hudBehavior !== 'free-float') return;
      if (panel.classList.contains('is-panel-expanded') || isPortraitLayoutViewport()) return;
      if (e.button !== 0 || e.target.closest('button, input, select, [role="tab"]')) return;
      const r = panel.getBoundingClientRect();
      dragging = true;
      sx = e.clientX;
      sy = e.clientY;
      ol = r.left;
      ot = r.top;
      panel.classList.add('is-free-floating', 'is-hud-dragging');
      panel.style.width = `${Math.round(r.width)}px`;
      panel.style.height = `${Math.round(r.height)}px`;
      panel.style.left = `${Math.round(ol)}px`;
      panel.style.top = `${Math.round(ot)}px`;
      try { handle.setPointerCapture(e.pointerId); } catch {}
    });
    handle.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const r = panel.getBoundingClientRect();
      const maxL = Math.max(4, window.innerWidth - Math.min(r.width, 160) - 4);
      const maxT = Math.max(48, window.innerHeight - 64);
      panel.style.left = `${Math.round(Math.max(4, Math.min(maxL, ol + (e.clientX - sx))))}px`;
      panel.style.top = `${Math.round(Math.max(48, Math.min(maxT, ot + (e.clientY - sy))))}px`;
    });
    const end = () => {
      if (!dragging) return;
      dragging = false;
      panel.classList.remove('is-hud-dragging');
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  };
  makePanelFreeDraggable('pane-left', '.pane-tabs');
  makePanelFreeDraggable('pane-right', '.pane-tabs');
  makePanelFreeDraggable('hud-slot-left-bottom', '.dock-bar');

  benchMonitor = initBenchMonitor({
    getVersions: () => {
      const snap = getInternalManifestSnapshot();
      return {
        frontend: snap?.version || $('rdk-pg-version')?.textContent || '2.2.19',
        buildHash: snap?.buildHash || '',
        parserId: state.moduleCtx?.plugin?.id || null,
        parserVersion: state.moduleCtx?.plugin?.version || null,
        configId: state.moduleCtx?.config?.game_id || null,
        configVersion: state.moduleCtx?.config?.version || null,
      };
    },
  });
  window.addEventListener('rdk-pg:benchmark-toggle', () => renderRuntimeSummary());

  // Real floating drag (and double-click reset) for the portrait Library notch.
  (() => {
    const notch = $('hud-slot-library-notch');
    const bar = $('bottom-dock')?.querySelector('.dock-bar');
    if (!notch || !bar) return;
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;
    const resetPos = () => {
      notch.style.removeProperty('--notch-left');
      notch.style.removeProperty('--notch-top');
      notch.style.removeProperty('--notch-transform');
      notch.style.removeProperty('--notch-w');
      notch.style.width = '';
      notch.style.height = '';
      const dock = $('bottom-dock');
      if (dock) {
        dock.style.width = '';
        dock.style.height = '';
      }
    };
    bar.addEventListener('dblclick', (e) => {
      if (e.target.closest('button')) return;
      if (!isPortraitLayoutViewport() || state.dock.fullscreen) return;
      resetPos();
    });
    bar.addEventListener('pointerdown', (e) => {
      if (!isPortraitLayoutViewport() || state.dock.fullscreen) return;
      if (e.button !== 0 || e.target.closest('button, input, select')) return;
      const rect = notch.getBoundingClientRect();
      const parentRect = notch.parentElement?.getBoundingClientRect() || { left: 0, top: 0 };
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      origLeft = rect.left - parentRect.left;
      origTop = rect.top - parentRect.top;
      notch.style.setProperty('--notch-transform', 'none');
      notch.style.setProperty('--notch-left', `${Math.round(origLeft)}px`);
      notch.style.setProperty('--notch-top', `${Math.round(origTop)}px`);
      notch.classList.add('is-dragging');
      try { bar.setPointerCapture(e.pointerId); } catch {}
    });
    bar.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const parentRect = notch.parentElement?.getBoundingClientRect() || { width: window.innerWidth, height: window.innerHeight };
      const notchRect = notch.getBoundingClientRect();
      const maxLeft = Math.max(4, parentRect.width - notchRect.width - 4);
      const maxTop = Math.max(4, parentRect.height - Math.min(notchRect.height, 80) - 4);
      const nextLeft = Math.max(4, Math.min(maxLeft, origLeft + (e.clientX - startX)));
      const nextTop = Math.max(4, Math.min(maxTop, origTop + (e.clientY - startY)));
      notch.style.setProperty('--notch-left', `${Math.round(nextLeft)}px`);
      notch.style.setProperty('--notch-top', `${Math.round(nextTop)}px`);
    });
    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      notch.classList.remove('is-dragging');
    };
    bar.addEventListener('pointerup', endDrag);
    bar.addEventListener('pointercancel', endDrag);
  })();

  $('tree-filter').addEventListener('input', renderHierarchy);
  $('btn-hier-toggle-all').addEventListener('click', toggleAllHierarchyNodes);
  let searchTimer = 0;
  $('img-search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = window.setTimeout(refreshAssetsView, 100);
  });
  $('tex-uv-toggle').addEventListener('change', (event) => {
    state.uvOverlayEnabled = event.currentTarget.checked;
    renderTexStrip();
  });
  $('opt-doubleside').addEventListener('change', (e) => viewport.setDoubleSide(e.target.checked));
  $('opt-grid').addEventListener('change', (e) => {
    viewport.setGridVisible(e.target.checked);
    if ($('hud-opt-grid')) $('hud-opt-grid').checked = e.target.checked;
  });
  $('opt-bbox').addEventListener('change', (e) => {
    viewport.setBboxVisible(e.target.checked);
    if ($('hud-opt-bbox')) $('hud-opt-bbox').checked = e.target.checked;
  });
  $('opt-wire-overlay').addEventListener('change', (e) => {
    viewport.setWireOverlay(e.target.checked);
    if ($('hud-opt-wire')) $('hud-opt-wire').checked = e.target.checked;
  });
  $('hud-opt-grid').addEventListener('change', (e) => {
    viewport.setGridVisible(e.target.checked);
    if ($('opt-grid')) $('opt-grid').checked = e.target.checked;
  });
  $('hud-opt-bbox').addEventListener('change', (e) => {
    viewport.setBboxVisible(e.target.checked);
    if ($('opt-bbox')) $('opt-bbox').checked = e.target.checked;
  });
  $('hud-opt-wire').addEventListener('change', (e) => {
    viewport.setWireOverlay(e.target.checked);
    if ($('opt-wire-overlay')) $('opt-wire-overlay').checked = e.target.checked;
  });
  $('opt-vertex-colors').addEventListener('change', (e) => viewport.setVertexColorsEnabled(e.target.checked));
  $('opt-palette').addEventListener('change', (e) => applyPalette(e.target.value));
  $('opt-layout-mode').addEventListener('change', (e) => syncLayoutProfile(e.target.value));
  $('opt-layout-surface')?.addEventListener('change', (e) => layoutStore.setSurface(e.target.value));
  $('btn-layout-reset')?.addEventListener('click', () => {
    const targetPreset = state.layout === 'adaptive' ? 'adaptive' : 'standard';
    layoutStore.setPreset(targetPreset);
    state.leftOpen = true;
    state.rightOpen = true;
    updatePaneLayout();
    syncDockUI();
  });
  $('opt-theme-tone').addEventListener('change', (e) => applyTone(e.target.value));
  $('opt-ambient-preset').addEventListener('change', (e) => {
    const preset = e.target.value;
    if (!AMBIENT_PRESET_OPTIONS.includes(preset)) {
      e.target.value = state.ambientPreset;
      return;
    }
    state.ambientPreset = preset;
    if (AMBIENT_PRESETS[preset]) {
      state.ambientColors = [...AMBIENT_PRESETS[preset]];
      state.ambientStops = 3;
    }
    applyAmbientBackground();
  });
  $('opt-ambient-stops').addEventListener('change', (e) => {
    const stops = Number(e.target.value);
    if (![1, 2, 3].includes(stops)) {
      e.target.value = String(state.ambientStops);
      return;
    }
    state.ambientStops = stops;
    state.ambientPreset = 'custom';
    applyAmbientBackground();
  });
  AMBIENT_COLOR_IDS.forEach((id, index) => {
    $(id).addEventListener('input', (e) => {
      state.ambientColors[index] = e.target.value;
      state.ambientPreset = 'custom';
      applyAmbientBackground();
    });
  });
  $('opt-backdrop').addEventListener('change', (e) => {
    const mode = VIEWPORT_BACKDROPS.includes(e.target.value) ? e.target.value : 'auto';
    localStorage.setItem(BACKDROP_KEY, mode);
    applyViewportBackdrop(mode);
  });
  $('opt-renderer').addEventListener('change', (e) => {
    const allowed = ['webgl2', 'webgpu', 'webgl-compat'];
    const val = allowed.includes(e.target.value) ? e.target.value : 'webgl2';
    localStorage.setItem(RENDERER_KEY, val);
    showBanner(t('view.rendererRestart'), 'info');
  });
  $('opt-hud-opacity').addEventListener('input', (e) => applyHudOpacity(Number(e.target.value)));
  $('opt-perf-solid').addEventListener('change', (e) => {
    const val = e.target.checked;
    try { localStorage.setItem(PERF_SOLID_KEY, val ? '1' : '0'); } catch {}
    applyPerfProfiles({ solid: val, noAnim: $('opt-perf-no-anim').checked });
  });
  $('opt-perf-no-anim').addEventListener('change', (e) => {
    const val = e.target.checked;
    try { localStorage.setItem(PERF_NO_ANIM_KEY, val ? '1' : '0'); } catch {}
    applyPerfProfiles({ solid: $('opt-perf-solid').checked, noAnim: val });
  });
  $('opt-dev-diag').addEventListener('change', (e) => {
    const show = e.target.checked;
    localStorage.setItem('rdk.pg.devDiag', show ? '1' : '0');
    applyDevDiagVisibility(show);
    window.dispatchEvent(new CustomEvent('rdk-pg:dev-diag-change', { detail: { enabled: show } }));
  });
  $('opt-uncatalogued-disc').addEventListener('change', (e) => {
    state.tryUncataloguedDisc = e.target.checked;
    localStorage.setItem(EXPERIMENTAL_UNCATALOGUED_DISC_KEY, state.tryUncataloguedDisc ? '1' : '0');
  });
  $('opt-experimental-modules').addEventListener('change', (e) => {
    const allow = e.target.checked;
    const activeExperimentalModule = state.moduleCtx?.experimental === true;
    if (!allow && activeExperimentalModule && !window.confirm(t('experimental.disableActiveConfirm'))) {
      e.target.checked = true;
      return;
    }
    state.allowExperimentalModules = allow;
    localStorage.setItem(EXPERIMENTAL_MODULES_KEY, allow ? '1' : '0');
    populatePresetModal();
    if ($('compat-modal')?.classList.contains('open') && state.compatCatalog) {
      renderCompatibilityModal(state.compatCatalog);
    }
    if (!allow && activeExperimentalModule) window.location.reload();
  });
  window.addEventListener('storage', (event) => {
    if (event.key !== EXPERIMENTAL_MODULES_KEY) return;
    state.allowExperimentalModules = event.newValue === '1';
    if (!state.allowExperimentalModules) {
      window.location.reload();
      return;
    }
    $('opt-experimental-modules').checked = true;
    populatePresetModal();
    if ($('compat-modal')?.classList.contains('open') && state.compatCatalog) {
      renderCompatibilityModal(state.compatCatalog);
    }
  });
  $('opt-experimental-plot').addEventListener('change', (e) => {
    state.showExperimentalPlotTools = e.target.checked;
    localStorage.setItem(EXPERIMENTAL_PLOT_KEY, state.showExperimentalPlotTools ? '1' : '0');
    applyExperimentalPlotVisibility();
  });
  $('opt-experimental-video-text')?.addEventListener('change', (e) => {
    state.experimentalVideoText = e.target.checked;
    localStorage.setItem(EXPERIMENTAL_VIDEO_TEXT_KEY, state.experimentalVideoText ? '1' : '0');
    window.dispatchEvent(new CustomEvent('rdk-pg:video-text-toggle', { detail: { enabled: state.experimentalVideoText } }));
    syncSubtitleStyleSettingsVisibility();
  });
  window.addEventListener('rdk-pg:video-transcripts-updated', (ev) => {
    const d = ev?.detail;
    if (!d?.key || !Array.isArray(d.cues)) return;
    state.videoTranscripts.set(d.key, d);
    const keepBoardId = $('reader-container')?.dataset.boardId || '';
    if (state.centerTab === 'reader') renderReaderPanel({ initialBoardId: keepBoardId || d.key });
    else syncLeftReaderSidebar();
    renderRuntimeSummary();
  });
  $('runtime-summary')?.closest('details')?.addEventListener('toggle', (ev) => {
    if (ev.target?.open) renderRuntimeSummary();
  });
  window.addEventListener('online', () => renderRuntimeSummary());
  window.addEventListener('offline', () => renderRuntimeSummary());
  const syncSubtitleStyleSettingsVisibility = () => {
    const wrap = $('subtitle-style-settings-wrap');
    if (wrap) wrap.hidden = !state.experimentalVideoText;
  };
  (() => {
    const anchor = $('opt-experimental-video-text')?.closest('label')?.nextElementSibling || $('opt-experimental-video-text')?.closest('label');
    if (!anchor?.parentElement || $('subtitle-style-settings-wrap')) return;
    const wrap = document.createElement('div');
    wrap.id = 'subtitle-style-settings-wrap';
    wrap.className = 'subtitle-style-settings';
    wrap.hidden = !state.experimentalVideoText;
    const emitSubtitlePrefs = () => {
      window.dispatchEvent(new CustomEvent('rdk-pg:subtitle-style-change', {
        detail: {
          style: $('opt-subtitle-style')?.value || 'classic',
          font: $('opt-subtitle-font')?.value || 'sans',
          offsetMs: Number($('opt-subtitle-offset')?.value ?? -350),
          tailMs: Number($('opt-subtitle-tail')?.value ?? 250),
          overlapMode: $('opt-subtitle-overlap')?.value || 'queue',
          audioPreset: $('opt-subtitle-audio-preset')?.value || 'raw16k',
          contextTags: $('opt-subtitle-context-tags')?.value || 'on',
          contextMode: $('opt-subtitle-context-mode')?.value || 'none',
        },
      }));
    };
    const makeRow = (labelText, id, key, options, defaultValue = options[0][0]) => {
      const lbl = document.createElement('label');
      lbl.className = 'kv';
      const k = document.createElement('span');
      k.className = 'k';
      k.textContent = labelText;
      const sel = document.createElement('select');
      sel.id = id;
      sel.className = 'select compact';
      for (const [val, txt] of options) {
        const o = document.createElement('option');
        o.value = val;
        o.textContent = txt;
        sel.appendChild(o);
      }
      try {
        const stored = localStorage.getItem(key);
        sel.value = stored !== null && options.some(([v]) => v === stored) ? stored : defaultValue;
      } catch {
        sel.value = defaultValue;
      }
      sel.addEventListener('change', () => {
        try { localStorage.setItem(key, sel.value); } catch {}
        emitSubtitlePrefs();
      });
      lbl.append(k, sel);
      return lbl;
    };
    wrap.append(
      makeRow('Subtitle style', 'opt-subtitle-style', 'rdk.pg.subtitleStyle', [
        ['classic', 'Classic (Instant)'],
        ['typewriter', 'Typewriter'],
        ['typespan', 'TypeSpan (Words)'],
        ['teleprompter', 'Teleprompter (Carousel)'],
      ], 'classic'),
      makeRow('Subtitle font', 'opt-subtitle-font', 'rdk.pg.subtitleFont', [
        ['sans', 'Sans'],
        ['serif', 'Serif'],
        ['mono', 'Mono'],
      ], 'sans'),
      makeRow('Subtitle timing (lead)', 'opt-subtitle-offset', 'rdk.pg.subtitleOffsetMs', [
        ['-1000', '-1.0s (Earlier)'],
        ['-600', '-0.6s (Earlier)'],
        ['-350', '-0.35s (Default lead)'],
        ['-150', '-0.15s (Slightly early)'],
        ['0', '0s (Exact)'],
        ['250', '+0.25s (Later)'],
        ['500', '+0.5s (Later)'],
        ['1000', '+1.0s (Later)'],
      ], '-350'),
      makeRow('Subtitle hold (tail)', 'opt-subtitle-tail', 'rdk.pg.subtitleTailMs', [
        ['0', '0s (Exact end)'],
        ['250', '+0.25s (Default hold)'],
        ['500', '+0.5s (Hold)'],
        ['750', '+0.75s (Hold)'],
        ['1000', '+1.0s (Hold)'],
        ['1500', '+1.5s (Hold)'],
      ], '250'),
      makeRow('Overlap mode', 'opt-subtitle-overlap', 'rdk.pg.subtitleOverlapMode', [
        ['queue', 'Sequential (wait for end)'],
        ['carousel', 'Multi-dialogue (stack / actor)'],
      ], 'queue'),
      makeRow('Audio prep (ASR)', 'opt-subtitle-audio-preset', 'rdk.pg.subtitleAudioPreset', [
        ['raw16k', 'Raw 16 kHz (no filtering · default)'],
        ['norm16k', 'Normalize (TinyASR peaks / quiet voice)'],
        ['bandpass16k', 'Voice bandpass 100–7000 Hz + Norm (PSX)'],
      ], 'raw16k'),
      makeRow('Context / metadata tags', 'opt-subtitle-context-tags', 'rdk.pg.subtitleContextTags', [
        ['on', 'Show speaker / #tag badges'],
        ['off', 'Text only (hide badges)'],
      ], 'on'),
      makeRow('Context analyzer (beta)', 'opt-subtitle-context-mode', 'rdk.pg.subtitleContextMode', [
        ['none', 'Off (0 MB · default)'],
        ['yamnet', 'Sound events — YAMNet (~15 MB)'],
        ['diarize', 'Speakers — Pyannote + WeSpeaker (~31 MB)'],
        ['both', 'Sound events + Speakers (~46 MB)'],
      ], 'none'),
    );
    anchor.after(wrap);
  })();
  window.addEventListener('storage', (event) => {
    if (event.key === 'rdk.pg.benchmarkMode') {
      benchMonitor?.setEnabled?.(event.newValue === '1', false);
      renderRuntimeSummary();
      return;
    }
    if (event.key !== EXPERIMENTAL_VIDEO_TEXT_KEY) return;
    state.experimentalVideoText = event.newValue === '1';
    if ($('opt-experimental-video-text')) $('opt-experimental-video-text').checked = state.experimentalVideoText;
    if ($('subtitle-style-settings-wrap')) $('subtitle-style-settings-wrap').hidden = !state.experimentalVideoText;
    syncSubtitleStyleSettingsVisibility();
    window.dispatchEvent(new CustomEvent('rdk-pg:video-text-toggle', { detail: { enabled: state.experimentalVideoText } }));
  });
  $('btn-import-plot-theme')?.addEventListener('click', () => $('plot-theme-file-input')?.click());
  $('plot-theme-file-input')?.addEventListener('change', async (e) => {
    if (!state.showExperimentalPlotTools) {
      e.target.value = '';
      return;
    }
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const def = registerTheme(parseAnyThemeJson(text));
      syncPaletteOptions();
      const hasLight = Boolean(Object.keys(def.tokens?.light || {}).length);
      const hasDark = Boolean(Object.keys(def.tokens?.dark || {}).length);
      applyTone(def.defaultTone || (hasLight && !hasDark ? 'light' : 'dark'));
      applyPalette(def.id);
      showBanner(`${t('theme.plotThemeImported')}: ${def.label}`, 'info');
    } catch (err) {
      showBanner(`${t('status.errorPrefix')} ${err.message}`, 'error');
    } finally {
      e.target.value = '';
    }
  });
  $('btn-reload-modules').addEventListener('click', async () => {
    const btn = $('btn-reload-modules');
    const progressId = beginHeaderProgress('cfg.loading');
    btn.disabled = true;
    try {
      const res = await reloadModulesSoft({
        loadPresetsCatalogFn: loadPresetsCatalog,
        loadCompatibilityCatalogFn: loadCompatibilityCatalog,
        checkInternalModulesFn: checkAndApplyModuleUpdates,
        moduleCtx: state.moduleCtx,
        connectModuleFn: connectModule,
        previewRenderer,
        configsIndexUrl: state.configsIndexUrl,
        parsersBaseUrl: state.parsersBaseUrl,
      });
      if (res.internalUpdate?.requiresFullReload) {
        updateHeaderProgress(progressId, 'runtime.purging');
        await purgeAllCachesAndReload({ previewRenderer });
        return;
      }
      if (res.catalog) {
        state.presets = res.catalog.presets;
        state.configsIndexUrl = res.catalog.configsIndexUrl;
        state.parsersBaseUrl = res.catalog.parsersBaseUrl;
        populatePresetModal();
      }
      if (res.compatCatalog) {
        state.compatCatalog = res.compatCatalog;
        if ($('compat-modal').classList.contains('open')) {
          renderCompatibilityModal(state.compatCatalog);
        }
      }
      renderMetaPanel();
      renderRuntimeSummary();
      showBanner(t('runtime.reloadDone'), 'info');
    } catch (err) {
      showBanner(`${t('status.errorPrefix')} ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
      endHeaderProgress(progressId);
    }
  });
  const handleFullPurge = async () => {
    const progressId = beginHeaderProgress('runtime.purging');
    try {
      await purgeAllCachesAndReload({ previewRenderer });
    } catch (err) {
      showBanner(`${t('status.errorPrefix')} ${err.message}`, 'error');
    } finally {
      endHeaderProgress(progressId);
    }
  };
  $('btn-purge-cache').addEventListener('click', handleFullPurge);
  $('compat-purge-cache').addEventListener('click', handleFullPurge);
  $('btn-reset-cam').addEventListener('click', () => viewport.fitCamera());

  // Quick Edge-Slide HUD & Dual-Mode 3D Picture-in-Picture controls
  $('btn-vp-hud-slide').addEventListener('click', () => setHudSlideOpen(!state.hudSlideOpen));
  $('btn-vp-hud-close').addEventListener('click', () => setHudSlideOpen(false));
  $('btn-vp-pip').addEventListener('click', () => pipController.toggle());
  $('hud-btn-pip').addEventListener('click', () => pipController.toggle());
  $('btn-docked-pip-expand').addEventListener('click', () => pipController.restoreInline());
  $('btn-docked-pip-close').addEventListener('click', () => pipController.restoreInline());
  $('hud-btn-reset').addEventListener('click', () => viewport.fitCamera());
  $('hud-btn-meta').addEventListener('click', async () => {
    if (!isDevDiagEnabled()) return;
    setHudSlideOpen(false);
    if (pipController.isActive()) pipController.restoreInline();
    await switchCenterTab('meta');
  });

  // BSO Solapa controls
  $('btn-bso-tray').addEventListener('click', () => setBsoTrayOpen(!state.bsoTrayOpen));
  $('bso-tray-close').addEventListener('click', () => setBsoTrayOpen(false));
  $('bso-tray-list-toggle').addEventListener('click', () => {
    state.bsoListOpen = !state.bsoListOpen;
    $('bso-tray-tracks').hidden = !state.bsoListOpen;
    $('bso-tray-list-toggle').setAttribute('aria-expanded', String(state.bsoListOpen));
  });
  document.addEventListener('pointerdown', (e) => {
    const target = e.target;
    if (
      state.bsoTrayOpen &&
      !$('bso-hud-tray')?.contains(target) &&
      !$('btn-bso-tray')?.contains(target)
    ) {
      setBsoTrayOpen(false);
    }
  });

  $('anim-toggle').addEventListener('click', () => {
    stopActionTimelinePlayback();
    viewport.setAnimationPlaying(!viewport.animPlaying);
    $('anim-toggle').textContent = viewport.animPlaying ? t('insp.pause') : t('insp.play');
  });
  $('anim-fps').addEventListener('change', (e) => {
    const fps = Number(e.target.value);
    if (Number.isFinite(fps) && fps > 0) {
      viewport.animFps = fps;
    }
  });
  $('anim-manual-fps').addEventListener('change', (e) => {
    if (!e.target.checked) {
      $('anim-fps').setCustomValidity('');
      viewport.animFps = viewport.animDefaultFps;
      $('anim-fps').value = String(viewport.animDefaultFps);
    }
    syncM3DFpsControls();
  });
  $('anim-scrubber').addEventListener('input', (e) => {
    stopActionTimelinePlayback();
    viewport.setAnimationPlaying(false);
    $('anim-toggle').textContent = t('insp.play');
    const f = Number(e.target.value) || 0;
    viewport.setAnimFrame(f);
    $('anim-frame-label').textContent = `${f} / ${$('anim-scrubber').max}`;
  });
  $('timeline-state-select').addEventListener('change', (event) => {
    const timeline = state.actionTimeline;
    const preset = timeline?.options.find((item) => item.id === event.target.value);
    if (!timeline || !preset) return;
    const resumePlayback = Boolean(timeline.timer);
    stopActionTimelinePlayback();
    timeline.selectedId = preset.id;
    timeline.tick = 0;
    renderActionTimeline();
    if (resumePlayback && preset.durationTicks > 1) toggleActionTimelinePlayback();
  });
  $('timeline-toggle').addEventListener('click', toggleActionTimelinePlayback);
  $('timeline-scrubber').addEventListener('input', (event) => {
    stopActionTimelinePlayback();
    if (!state.actionTimeline) return;
    state.actionTimeline.tick = Number(event.target.value);
    renderActionTimelineFrame();
  });
  $('m3a-expression')?.addEventListener('change', (e) => {
    if (e.target.value === '') return;
    const res = viewport.setMaterialTrackState({ expression: Number(e.target.value) });
    if (res) {
      if ($('m3a-eyes') && res.eyeFrame !== undefined) $('m3a-eyes').value = String(res.eyeFrame);
      if ($('m3a-mouth') && res.mouthFrame !== undefined) $('m3a-mouth').value = String(res.mouthFrame);
      if ($('m3a-autoblink')) $('m3a-autoblink').checked = Boolean(res.autoBlink);
    }
  });
  $('m3a-eyes').addEventListener('change', (e) => {
    if ($('m3a-expression')) $('m3a-expression').value = '';
    $('m3a-autoblink').checked = false;
    viewport.setMaterialTrackState({ eyes: Number(e.target.value), autoBlink: false });
  });
  $('m3a-mouth').addEventListener('change', (e) => {
    if ($('m3a-expression')) $('m3a-expression').value = '';
    viewport.setMaterialTrackState({ mouth: Number(e.target.value) });
  });
  $('m3a-track-controls').addEventListener('change', (event) => {
    const trackId = event.target?.dataset?.m3aTrackId;
    if (trackId) viewport.setMaterialTrackState({ tracks: { [trackId]: Number(event.target.value) } });
  });
  $('m3a-autoblink').addEventListener('change', (e) => {
    if ($('m3a-expression') && e.target.checked) $('m3a-expression').value = '';
    viewport.setMaterialTrackState({ autoBlink: e.target.checked });
  });

  $('btn-scan-xa').addEventListener('click', async () => {
    if (!state.session?.scanXaTracks) return;
    $('btn-scan-xa').disabled = true;
    try {
      const tracks = await state.session.scanXaTracks();
      renderXaTracks($('xa-list'), state.session, tracks, state.objectUrls, {
        onSelectTrack: selectAudioTrack,
        registerTrack: registerAudioTrack,
        workerPool,
      });
    } finally {
      $('btn-scan-xa').disabled = false;
    }
  });

  // Unified Audio Deck wiring
  const audioEl = $('audio-deck-el');
  audioEl.addEventListener('play', () => { syncDeckRowIcons(); startDeckTicker(); });
  audioEl.addEventListener('pause', () => { syncDeckRowIcons(); syncDeckTime(); });
  audioEl.addEventListener('ended', () => {
    if (!isCurrentAudioEndedEvent(audioEl, audioDeck.loadedToken, audioDeck.loadToken)) return;
    syncDeckRowIcons();
    syncDeckTime();
    if (state.audioLoopMode === 'one') return;
    const tracks = audioDeck.tracks;
    if (!tracks.length) return;
    if (state.audioLoopMode === 'all') {
      if (tracks.length === 1) {
        audioEl.currentTime = 0;
        playAudioDeckTrack(audioEl);
      } else {
        stepAudioTrack(1);
      }
      return;
    }
    const curIdx = tracks.indexOf(audioDeck.activeTrack);
    if (curIdx >= 0 && curIdx + 1 < tracks.length) {
      stepAudioTrack(1);
    }
  });
  audioEl.addEventListener('loadedmetadata', syncDeckTime);
  audioEl.addEventListener('timeupdate', () => { if (!audioDeck.seeking) syncDeckTime(); });

  const toggleAudioPlayback = () => {
    if (!audioDeck.activeTrack || !audioEl.src) return;
    if (audioEl.ended) audioEl.currentTime = 0;
    if (audioEl.paused) playAudioDeckTrack(audioEl);
    else audioEl.pause();
  };
  const broadcastAudioVolume = () => {
    try {
      window.dispatchEvent(new CustomEvent('rdk-pg:volume-change', {
        detail: { volume: state.volume, muted: state.muted, source: 'audio' },
      }));
    } catch {}
  };
  const toggleMute = () => {
    state.muted = !state.muted;
    applyAudioVolume();
    broadcastAudioVolume();
  };
  const onVolumeInput = (e) => {
    const val = Math.max(0, Math.min(1, Number(e.target.value) || 0));
    state.volume = val;
    if (val > 0 && state.muted) state.muted = false;
    try { localStorage.setItem(AUDIO_VOL_KEY, String(val)); } catch {}
    applyAudioVolume();
    broadcastAudioVolume();
  };
  window.addEventListener('rdk-pg:volume-change', (ev) => {
    const detail = ev?.detail;
    if (!detail || detail.source === 'audio') return;
    if (Number.isFinite(detail.volume)) state.volume = Math.max(0, Math.min(1, detail.volume));
    if (typeof detail.muted === 'boolean') state.muted = detail.muted;
    applyAudioVolume();
  });
  $('bso-tray-play').addEventListener('click', toggleAudioPlayback);
  $('bso-tray-prev').addEventListener('click', () => stepAudioTrack(-1));
  $('bso-tray-next').addEventListener('click', () => stepAudioTrack(1));
  $('bso-tray-loop').addEventListener('click', cycleAudioLoopMode);
  $('bso-tray-mute').addEventListener('click', toggleMute);
  $('bso-tray-vol').addEventListener('input', onVolumeInput);
  const seekInput = $('bso-tray-seek');
  seekInput.addEventListener('input', (e) => {
    if (!Number.isFinite(audioEl.duration) || audioEl.duration <= 0) return;
    const pct = Math.max(0, Math.min(100, Number(e.target.value) || 0)) / 100;
    audioEl.currentTime = pct * audioEl.duration;
    syncDeckTime();
  });
  seekInput.addEventListener('pointerdown', (e) => {
    audioDeck.seeking = true;
    try { seekInput.setPointerCapture(e.pointerId); } catch {}
  });
  const stopSeek = () => { audioDeck.seeking = false; };
  seekInput.addEventListener('pointerup', stopSeek);
  seekInput.addEventListener('pointercancel', stopSeek);
  $('bso-tray-download').addEventListener('click', () => {
    const tr = audioDeck.activeTrack;
    if (!tr?.url) return;
    const a = document.createElement('a');
    a.href = tr.url;
    a.download = tr.filename || 'track.wav';
    document.body.appendChild(a);
    a.click();
    a.remove();
  });
  $('bso-tray-share').addEventListener('click', () => {
    setBsoTrayOpen(false);
    openShareModal('audio');
  });

  const openModal = () => {
    if (!isDevDiagEnabled()) return;
    $('module-modal').classList.add('open');
  };
  const openCustomModuleModal = () => {
    $('module-modal').classList.add('open');
  };
  $('btn-open-compat').addEventListener('click', () => openCompatModal(false));
  $('compat-refresh').addEventListener('click', () => openCompatModal(true));
  $('compat-close').addEventListener('click', () => $('compat-modal').classList.remove('open'));
  $('compat-modal').addEventListener('click', (e) => {
    if (e.target === $('compat-modal')) $('compat-modal').classList.remove('open');
  });
  $('img-modal-prev').addEventListener('click', () => stepLightbox(-1));
  $('img-modal-next').addEventListener('click', () => stepLightbox(1));
  $('img-modal-close').addEventListener('click', closeImageLightbox);
  $('img-modal').addEventListener('click', (e) => {
    if (e.target === $('img-modal')) closeImageLightbox();
  });
  $('img-modal-clut-prev')?.addEventListener('click', () => stepLightboxClut(-1));
  $('img-modal-clut-next')?.addEventListener('click', () => stepLightboxClut(1));
  $('img-modal-anim-toggle')?.addEventListener('click', () => {
    if (!viewport2D?.spriteAnim) return;
    viewport2D.setSpritePlaying(!viewport2D.spritePlaying);
  });
  $('img-modal-anim-prev')?.addEventListener('click', () => {
    const len = viewport2D?.spriteAnim?.frames?.length || 0;
    if (len < 2) return;
    viewport2D.setSpriteFrame((viewport2D.spriteFrameIdx - 1 + len) % len);
  });
  $('img-modal-anim-next')?.addEventListener('click', () => {
    const len = viewport2D?.spriteAnim?.frames?.length || 0;
    if (len < 2) return;
    viewport2D.setSpriteFrame((viewport2D.spriteFrameIdx + 1) % len);
  });
  document.querySelectorAll('#img-modal [data-zoom]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.lightbox.zoom = btn.dataset.zoom;
      ensureViewport2D().setZoom(btn.dataset.zoom);
    });
  });
  $('img-modal-pixel').addEventListener('change', (e) => {
    state.lightbox.pixelated = e.target.checked;
    viewport2D?.setPixelated(e.target.checked);
  });
  $('img-modal-export').addEventListener('click', async () => {
    const item = state.lightbox.item;
    const exportCanvas = viewport2D?.sourceCanvas || item?.canvas;
    if (!exportCanvas) return;
    try {
      await exportCanvasToPng(exportCanvas, sanitizeFilename(item?.name || 'sprite', 'png'));
      showBanner(`${t('export.done')}: ${sanitizeFilename(item?.name || 'sprite', 'png')}`, 'info');
    } catch (err) {
      showBanner(`${t('status.errorPrefix')} ${err.message}`, 'error');
    }
  });

  $('img-modal-share').addEventListener('click', () => openShareModal('2d'));
  $('btn-vp-share').addEventListener('click', () => openShareModal('3d'));
  $('btn-share-embed').addEventListener('click', () => openShareModal(null));
  $('share-close').addEventListener('click', () => $('share-modal').classList.remove('open'));
  $('share-modal').addEventListener('click', (e) => {
    if (e.target === $('share-modal')) $('share-modal').classList.remove('open');
  });
  ['share-file-url', 'share-open-url'].forEach((id) => {
    $(id).addEventListener('input', updateShareOutputs);
  });
  ['share-ui', 'share-mode', 'share-bg', 'share-renderer', 'share-background-mode', 'share-pip-mode', 'share-open-btn'].forEach((id) => {
    $(id).addEventListener('change', updateShareOutputs);
  });
  $('share-copy-url').addEventListener('click', () => copyShareText($('share-direct-url')));
  $('share-copy-iframe').addEventListener('click', () => copyShareText($('share-iframe-code')));

  $('btn-export-glb').addEventListener('click', async () => {
    const cloned = viewport.buildTexturedExportClone();
    if (!cloned) { showBanner(t('export.none'), 'warn'); return; }
    try {
      const fn = sanitizeFilename(state.selectedLabel, 'glb');
      await exportObject3DToGlb(cloned.object, fn);
      showBanner(`${t('export.done')}: ${fn}`, 'info');
    } catch (err) {
      showBanner(`${t('status.errorPrefix')} ${err.message}`, 'error');
    } finally {
      cloned.dispose();
    }
  });
  $('btn-export-obj').addEventListener('click', async () => {
    const cloned = viewport.buildTexturedExportClone();
    if (!cloned) { showBanner(t('export.none'), 'warn'); return; }
    try {
      const res = await exportObject3DToObjZip(cloned.object, state.selectedLabel);
      showBanner(`${t('export.done')}: ${res.filename}`, 'info');
    } catch (err) {
      showBanner(`${t('status.errorPrefix')} ${err.message}`, 'error');
    } finally {
      cloned.dispose();
    }
  });
  $('btn-export-json').addEventListener('click', () => {
    const fn = sanitizeFilename(`${state.selectedLabel || 'session'}-meta`, 'json');
    exportJsonFile({
      title: state.moduleCtx?.config?.title || 'RDK.PG',
      runtime: state.moduleCtx?.runtime || null,
      capabilities: state.session?.caps || null,
      summary: state.session?.summary || null,
      selection: state.selectedLabel,
    }, fn);
    showBanner(`${t('export.done')}: ${fn}`, 'info');
  });
  $('btn-editor-undo').addEventListener('click', () => { editorBridge.commands.undo(); syncEditorUI(); });
  $('btn-editor-redo').addEventListener('click', () => { editorBridge.commands.redo(); syncEditorUI(); });

  $('btn-open-module').addEventListener('click', openModal);
  $('btn-open-custom-module').addEventListener('click', openCustomModuleModal);
  $('modal-close').addEventListener('click', () => $('module-modal').classList.remove('open'));
  $('module-modal').addEventListener('click', (e) => {
    if (e.target === $('module-modal')) $('module-modal').classList.remove('open');
  });
  $('btn-pick-local-config').addEventListener('click', () => $('modal-config-file').click());
  $('btn-pick-local-parser').addEventListener('click', () => $('modal-parser-file').click());
  const syncModalFileCaption = (captionEl, file) => {
    if (!captionEl) return;
    captionEl.textContent = file ? file.name : t('cfg.noFile');
    captionEl.hidden = !file;
    captionEl.classList.toggle('is-set', Boolean(file));
  };
  $('modal-config-file').addEventListener('change', (e) => {
    syncModalFileCaption($('local-config-name'), e.target.files?.[0] || null);
  });
  $('modal-parser-file').addEventListener('change', (e) => {
    syncModalFileCaption($('local-parser-name'), e.target.files?.[0] || null);
  });
  $('modal-clear-files').addEventListener('click', () => {
    $('modal-config-file').value = '';
    $('modal-parser-file').value = '';
    syncModalFileCaption($('local-config-name'), null);
    syncModalFileCaption($('local-parser-name'), null);
  });
  $('modal-preset').addEventListener('change', (e) => {
    const p = state.presets.find(x => x.id === e.target.value);
    if (!p) return;
    $('modal-config-url').value = p.config_url || '';
    $('modal-parser-url').value = p.parser_url || '';
  });
  $('modal-apply').addEventListener('click', async () => {
    $('module-modal').classList.remove('open');
    await connectModule({
      configUrl: $('modal-config-url').value.trim(),
      configFile: $('modal-config-file').files?.[0] || null,
      parserUrl: $('modal-parser-url').value.trim(),
      parserFile: $('modal-parser-file').files?.[0] || null,
    });
  });

  const fileInput = $('disc-file-input');
  const chooseLocalFile = () => fileInput.click();
  $('btn-open-disc').addEventListener('click', () => {
    const overlayIsVisible = !$('drop-overlay')?.classList.contains('hidden');
    setOpenDiscTrayOpen(!overlayIsVisible);
  });
  $('open-disc-tray-close').addEventListener('click', () => setOpenDiscTrayOpen(false));
  $('btn-drop-choose').addEventListener('click', chooseLocalFile);
  $('btn-tray-choose').addEventListener('click', chooseLocalFile);
  fileInput.addEventListener('change', () => {
    if (fileInput.files?.[0]) {
      setOpenDiscTrayOpen(false);
      mountDiscFile(fileInput.files[0]);
    }
  });

  $('drop-url-input').addEventListener('input', (e) => syncDiscPathInputs(e.target.value));
  $('tray-url-input').addEventListener('input', (e) => syncDiscPathInputs(e.target.value));
  $('btn-drop-url-clear').addEventListener('click', () => {
    syncDiscPathInputs('');
    $('drop-url-input').focus();
  });
  $('btn-tray-url-clear').addEventListener('click', () => {
    syncDiscPathInputs('');
    $('tray-url-input').focus();
  });
  $('drop-url-form').addEventListener('submit', (e) => {
    e.preventDefault();
    mountDiscPath($('drop-url-input').value);
  });
  $('tray-url-form').addEventListener('submit', (e) => {
    e.preventDefault();
    mountDiscPath($('tray-url-input').value);
  });
  syncDiscPathInputs('');

  const drop = $('drop-overlay');
  const dropStage = $('center-stage');
  dropStage.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('drag'); });
  dropStage.addEventListener('dragleave', (e) => {
    if (!(e.relatedTarget instanceof Node) || !dropStage.contains(e.relatedTarget)) {
      drop.classList.remove('drag');
    }
  });
  dropStage.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('drag');
    const f = e.dataTransfer?.files?.[0];
    if (f) mountDiscFile(f);
  });

  const discTray = $('open-disc-tray');
  discTray.addEventListener('dragover', (e) => { e.preventDefault(); discTray.classList.add('drag'); });
  discTray.addEventListener('dragleave', (e) => {
    if (!(e.relatedTarget instanceof Node) || !discTray.contains(e.relatedTarget)) {
      discTray.classList.remove('drag');
    }
  });
  discTray.addEventListener('drop', (e) => {
    e.preventDefault();
    discTray.classList.remove('drag');
    const f = e.dataTransfer?.files?.[0];
    if (f) {
      setOpenDiscTrayOpen(false);
      mountDiscFile(f);
    }
  });

  $('lang-picker').addEventListener('change', (e) => setLanguage(e.target.value).catch(() => {}));
  document.addEventListener('rdk-language-changed', () => {
    renderHeaderProgress();
    renderRuntimeSummary();
    renderSessionInspector(state.session);
    syncEditorUI();
    renderHierarchy();
    refreshAssetsView();
    updateScrollableTabsLabels(t('tabs.scrollLeft'), t('tabs.scrollRight'));
    refreshAllScrollableTabs(false);
    if (!audioDeck.activeTrack && $('bso-tray-track')) $('bso-tray-track').textContent = t('audio.selectTrack');
    syncDeckRowIcons();
    syncDockUI();
    renderLayoutDockingControls();
    syncSlideHudKv();
    renderMetaPanel();
    syncPaletteOptions();
    applyTone(state.tone);
    applyPalette(state.palette);
    applyAmbientBackground();
    syncLoopUI();
    syncPageMeta();
    syncLeftPaneContext(state.centerTab);
    syncAudioStage();
    renderSelectionForCurrentTab();
    if (state.centerTab === 'video') refreshVideoView();
    if (state.centerTab === 'reader') renderReaderPanel();
    if ($('share-modal').classList.contains('open')) updateShareOutputs();
  });
  multiplayer.onEvent(() => renderRuntimeSummary());
  window.addEventListener('beforeunload', () => {
    pipController.restoreInline();
    trayWave.dispose();
    embedBridge?.dispose();
    workerPool.dispose();
    previewRenderer.dispose();
    viewport2D?.dispose();
    clearObjectUrls();
  });
}

function initEmbedApi() {
  embedBridge = new EmbedApiBridge({
    allowedOrigin: embedParams.allowedOrigin,
    handlers: {
      loadModule: async ({ configUrl, parserUrl, configObject }) => {
        const ctx = await connectModule({ configUrl, parserUrl, configObject });
        if (!ctx) throw new Error('Failed to load module');
        return { gameId: ctx.config.game_id, title: ctx.config.title, runtime: ctx.runtime };
      },
      loadCustomMetadata: async ({ configJson, configObject, parserUrl }) => {
        const obj = configObject || (typeof configJson === 'string' ? JSON.parse(configJson) : null);
        const ctx = await connectModule({ configObject: obj, parserUrl });
        if (!ctx) throw new Error('Failed to load custom metadata config');
        return { gameId: ctx.config.game_id, title: ctx.config.title, runtime: ctx.runtime };
      },
      loadFile: async ({ file, url, name }) => {
        if (file instanceof File || file instanceof Blob) {
          const f = file instanceof File ? file : new File([file], name || 'upload.bin');
          await mountDiscFile(f);
          return { mounted: f.name };
        }
        if (file instanceof ArrayBuffer) {
          const f = new File([file], name || 'buffer.bin');
          await mountDiscFile(f);
          return { mounted: f.name };
        }
        if (url) {
          const remote = await HttpRangeFile.open(url, { name });
          await mountDiscFile(remote);
          return { mounted: remote.name, size: remote.size, ranged: Boolean(remote.isHttpRange) };
        }
        throw new Error('loadFile requires { file } or { url }.');
      },
      openAsset: async ({ asset, type }) => {
        if (!state.session) return { opened: false };
        await ensureUnifiedAssets({ includeImages: type === '2d' || Boolean(asset) });
        if (asset) {
          const match = findAssetByQuery(state.unifiedAssets, asset);
          if (match) {
            await openAssetItem(match);
            return { opened: true, id: match.id, name: match.name };
          }
        }
        if (type === '2d') { await switchCenterTab('images2d'); return { opened: true, view: '2d' }; }
        if (type === 'audio') { await switchCenterTab('audio'); return { opened: true, view: 'audio' }; }
        if (type === 'video') { await switchCenterTab('video'); return { opened: true, view: 'video' }; }
        if (type === 'reader') { await switchCenterTab('reader'); return { opened: true, view: 'reader' }; }
        await switchCenterTab('scene3d');
        return { opened: true, view: '3d' };
      },
      setRenderMode: async ({ mode }) => {
        viewport.setRenderMode(mode);
        document.querySelectorAll('[data-render-mode]').forEach((b) => {
          b.classList.toggle('active', b.dataset.renderMode === mode);
        });
        return { ok: true, mode };
      },
      setCameraPreset: async ({ preset }) => {
        viewport.setCameraPreset(preset);
        return { ok: true, preset };
      },
      setBackdrop: async ({ backdrop }) => {
        applyViewportBackdrop(backdrop);
        return { ok: true, backdrop };
      },
      setView: async ({ view }) => {
        const map = { '3d': 'scene3d', '2d': 'images2d', audio: 'audio', video: 'video', reader: 'reader', transcript: 'reader', plotbook: 'reader', teleprompter: 'reader' };
        const tab = map[view] || view;
        await switchCenterTab(tab);
        if (view === 'teleprompter') renderReaderPanel({ initialMode: 'teleprompter' });
        return { ok: true, view: tab };
      },
      openBoard: async ({ boardId, teleprompter }) => {
        await switchCenterTab('reader');
        renderReaderPanel({ initialBoardId: boardId || '', initialMode: teleprompter ? 'teleprompter' : 'reader' });
        return { ok: true, boardId: boardId || '' };
      },
      setTeleprompter: async ({ enabled }) => {
        await switchCenterTab('reader');
        renderReaderPanel({ initialMode: enabled ? 'teleprompter' : 'reader' });
        return { ok: true, teleprompter: Boolean(enabled) };
      },
      listAssets: async () => {
        await ensureUnifiedAssets({ includeImages: state.assetsImagesLoaded });
        const list = state.unifiedAssets.map(({ id, kind, format, source, name, meta, role }) => ({
          id, kind, format, source, name, meta, role: role || 'play',
        }));
        embedBridge.emit('assets-list', { assets: list });
        return list;
      },
    },
  });
}

function revealBootWorkspace() {
  const root = document.documentElement;
  const reduceMotion = root.classList.contains('rdk-perf-no-anim')
    || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  requestAnimationFrame(() => {
    if (!reduceMotion) root.classList.add('rdk-boot-entering');
    root.classList.remove('rdk-i18n-pending', 'rdk-boot-pending');
    if (!reduceMotion) {
      window.setTimeout(() => root.classList.remove('rdk-boot-entering'), 260);
    }
  });
}

async function boot() {
  const lang = getPreferredLanguage();
  $('lang-picker').value = lang;
  const hasCachedLocale = hasPreloadedLocale(lang);
  const localeSyncPromise = setLanguage(lang, {
    silentIfUnchanged: hasCachedLocale,
    cacheMode: hasCachedLocale ? 'no-cache' : 'default',
  }).catch((error) => {
    console.error(`Could not initialize the ${lang} locale.`, error);
    showBanner(`Could not load language ${lang}: ${error.message}`, 'error');
  });
  let savedRenderer = 'webgl2';
  try {
    if (!hasCachedLocale) {
      await localeSyncPromise;
    }
    applyExperimentalPlotVisibility();
    if (embedParams.embed) {
      document.body.classList.add('embed-mode');
      if (embedParams.ui === 'none') document.body.classList.add('embed-ui-none');
    }
    initSplitters();
    initHudDragAndDrop();
    wireEvents();
    layoutStore.subscribe((snap) => applyLayoutStateSnapshot(snap, { update: true }));
    applyLayoutStateSnapshot(layoutStore.getState(), { update: false });
    installGlobalLayoutApi(layoutStore, {
      onSetCollapsed: (moduleId, collapsed) => {
        if (moduleId === 'tree') {
          state.leftOpen = !collapsed;
          updatePaneLayout();
        } else if (moduleId === 'info') {
          state.rightOpen = !collapsed;
          updatePaneLayout();
        } else {
          const dockKey = MODULE_TO_DOCK_KEY[moduleId] || moduleId;
          const slot = getDockModuleSlot(dockKey);
          if (slot === 'centerTabs') state.centerDockTab = collapsed ? null : dockKey;
          else if (slot === 'rightBottom') {
            state.dock.libraryCollapsed = collapsed;
            if (!collapsed) state.dock.rightTab = dockKey;
          } else {
            state.dock.collapsed = collapsed;
            if (!collapsed) state.dock.leftTab = dockKey;
          }
          syncDockUI();
        }
      },
    });
    installGlobalScrollableTabsApi();
    initScrollableTabs({
      labelLeft: t('tabs.scrollLeft'),
      labelRight: t('tabs.scrollRight'),
    });
    initEmbedApi();
    applyAssetControlsUI();
    refreshAssetsView();
    renderRuntimeSummary();
    renderMetaPanel();
    syncBsoUI();
    applyAudioVolume();
    syncSlideHudKv();
    syncEditorUI();
    const savedBackdrop = embedParams.backdrop || localStorage.getItem(BACKDROP_KEY) || 'auto';
    applyViewportBackdrop(savedBackdrop);
    const devDiag = isDevDiagEnabled();
    $('opt-dev-diag').checked = devDiag;
    applyDevDiagVisibility(devDiag);
    $('opt-experimental-modules').checked = state.allowExperimentalModules;
    $('opt-uncatalogued-disc').checked = state.tryUncataloguedDisc;
    if ($('opt-experimental-video-text')) $('opt-experimental-video-text').checked = state.experimentalVideoText;
    if ($('subtitle-style-settings-wrap')) $('subtitle-style-settings-wrap').hidden = !state.experimentalVideoText;
    const rawRenderer = localStorage.getItem(RENDERER_KEY);
    const requestedRenderer = embedParams.rendererSpecified ? embedParams.renderer : rawRenderer;
    savedRenderer = ['webgl2', 'webgpu', 'webgl-compat'].includes(requestedRenderer) ? requestedRenderer : 'webgl2';
    $('opt-renderer').value = savedRenderer;
    $('opt-layout-mode').value = state.layout;
    syncLeftPaneContext(state.centerTab);
    syncAudioStage();
    updatePaneLayout();
    syncDockUI();
    setSceneAspect(state.sceneAspect);
    setSceneMode(state.sceneMode);
  } finally {
    revealBootWorkspace();
  }

  await viewport.init(savedRenderer);
  if (embedParams.mode) {
    viewport.setRenderMode(embedParams.mode);
    document.querySelectorAll('[data-render-mode]').forEach((b) => {
      b.classList.toggle('active', b.dataset.renderMode === embedParams.mode);
    });
  }

  const [, catalog] = await Promise.all([
    loadInternalManifest().catch(() => null),
    loadPresetsCatalog('./presets.json').catch(() => ({ presets: [], configsIndexUrl: '', parsersBaseUrl: '' })),
  ]);
  renderRuntimeSummary();
  state.presets = catalog.presets;
  state.configsIndexUrl = catalog.configsIndexUrl;
  state.parsersBaseUrl = catalog.parsersBaseUrl;
  populatePresetModal();
  renderMetaPanel();
  syncPageMeta();

  embedBridge.emit('ready', {
    embed: embedParams.embed,
    presetId: embedParams.presetId,
    hasFile: Boolean(embedParams.fileUrl),
  });

  if (embedParams.configUrl) {
    $('modal-config-url').value = embedParams.configUrl;
    $('modal-parser-url').value = embedParams.parserUrl;
    await connectModule({ configUrl: embedParams.configUrl, parserUrl: embedParams.parserUrl });
  } else if (embedParams.presetId) {
    const p = state.presets.find(x => x.id === embedParams.presetId);
    if (p) {
      $('modal-preset').value = p.id;
      $('modal-config-url').value = p.config_url;
      $('modal-parser-url').value = p.parser_url;
      await connectModule({ configUrl: p.config_url, parserUrl: p.parser_url });
    } else {
      showBanner(`Preset not found: ${embedParams.presetId}`, 'warn');
    }
  }

  if (embedParams.fileUrl) {
    const progressId = beginHeaderProgress('progress.loadingRemote', embedParams.fileUrl);
    try {
      const remoteFile = await HttpRangeFile.open(embedParams.fileUrl);
      await mountDiscFile(remoteFile);
      syncDiscPathInputs(embedParams.fileUrl);
      embedBridge.emit('disc-loaded', {
        file: remoteFile.name,
        size: remoteFile.size,
        ranged: Boolean(remoteFile.isHttpRange),
      });
      if (embedParams.asset) {
        await ensureUnifiedAssets({ includeImages: true });
        const match = findAssetByQuery(state.unifiedAssets, embedParams.asset);
        if (match) {
          await openAssetItem(match);
          if (Number.isInteger(embedParams.expression) && embedParams.expression >= 0 && viewport.activeAnimatedModel) {
            viewport.setMaterialTrackState({ actorKey: match.ref, expression: embedParams.expression });
            if ($('m3a-expression')) $('m3a-expression').value = String(embedParams.expression);
          }
        }
      } else if (embedParams.type === '2d') {
        await switchCenterTab('images2d');
      } else if (embedParams.type === 'audio') {
        await switchCenterTab('audio');
      } else if (embedParams.type === 'video') {
        await switchCenterTab('video');
      } else if (embedParams.type === 'reader') {
        await switchCenterTab('reader');
        renderReaderPanel({
          initialBoardId: embedParams.board || '',
          initialMode: embedParams.teleprompter ? 'teleprompter' : '',
        });
      }
    } catch (err) {
      const msg = err?.rdkCode === 'gdrive-blocked'
        ? t('drop.gdriveBlocked')
        : err?.rdkCode === 'cors-network'
          ? t('drop.corsBlocked')
          : `${t('status.errorPrefix')} ${err.message}`;
      showBanner(msg, err?.rdkCode === 'gdrive-blocked' ? 'warn' : 'error');
      embedBridge.emit('error', { message: err.message, code: err?.rdkCode || '' });
    } finally {
      endHeaderProgress(progressId);
    }
  } else if (embedParams.type === '2d') {
    await switchCenterTab('images2d');
  } else if (embedParams.type === 'audio') {
    await switchCenterTab('audio');
  } else if (embedParams.type === 'video') {
    await switchCenterTab('video');
  } else if (embedParams.type === 'reader') {
    await switchCenterTab('reader');
    renderReaderPanel({
      initialBoardId: embedParams.board || '',
      initialMode: embedParams.teleprompter ? 'teleprompter' : '',
    });
  }
}

function initPwa() {
  const installBtn = $('btn-pwa-install');
  const offlinePill = $('offline-pill');
  const iosModal = $('pwa-ios-modal');
  if (!installBtn || !offlinePill || !iosModal) return;

  const syncOnline = () => {
    offlinePill.hidden = navigator.onLine !== false;
  };
  window.addEventListener('online', syncOnline);
  window.addEventListener('offline', syncOnline);
  syncOnline();

  if ('serviceWorker' in navigator && !embedParams.embed) {
    const registerSw = () => {
      navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' })
        .then((reg) => {
          if (reg.waiting) reg.waiting.postMessage({ type: 'RDK_SKIP_WAITING' });
          reg.addEventListener('updatefound', () => {
            const installing = reg.installing;
            if (!installing) return;
            installing.addEventListener('statechange', () => {
              if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                installing.postMessage({ type: 'RDK_SKIP_WAITING' });
              }
              renderRuntimeSummary();
            });
          });
          renderRuntimeSummary();
        })
        .catch(() => {});
      requestPersistentStorageIfInstalled().then(() => renderRuntimeSummary()).catch(() => {});
    };
    if (document.readyState === 'complete') {
      registerSw();
    } else {
      window.addEventListener('load', registerSw, { once: true });
    }
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      renderRuntimeSummary();
    });
  }

  if (embedParams.embed) return;

  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;
  if (isStandalone) {
    installBtn.hidden = true;
    return;
  }

  const isIOS = /iphone|ipad|ipod/i.test(window.navigator.userAgent || '');
  let deferredPrompt = null;

  if (isIOS) {
    installBtn.hidden = false;
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    installBtn.hidden = false;
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    installBtn.hidden = true;
    iosModal.classList.remove('open');
  });

  installBtn.addEventListener('click', async () => {
    if (deferredPrompt) {
      await deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      if (outcome === 'accepted') {
        deferredPrompt = null;
        installBtn.hidden = true;
      }
      return;
    }
    if (isIOS) {
      iosModal.classList.add('open');
    }
  });

  $('pwa-ios-close').addEventListener('click', () => iosModal.classList.remove('open'));
  $('pwa-ios-ok').addEventListener('click', () => iosModal.classList.remove('open'));
  iosModal.addEventListener('click', (e) => {
    if (e.target === iosModal) iosModal.classList.remove('open');
  });
}

installGlobalThemeApi({
  onRegistryChange: () => syncPaletteOptions(),
  onApply: (paletteId, tone) => {
    if (paletteId && hasTheme(paletteId)) applyPalette(paletteId);
    if (tone && THEME_TONES.includes(tone)) applyTone(tone);
  },
  onSetTone: (tone) => applyTone(tone),
  onGetState: () => ({ palette: state.palette, tone: state.tone, theme: state.theme }),
});
syncPaletteOptions();
applyTone(state.tone);
applyPalette(state.palette);
applyAmbientBackground();
syncLoopUI();
applyHudOpacity(state.hudOpacity);
applyPerfProfiles();
initPwa();
boot();
