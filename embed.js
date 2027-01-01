/**
 * Lightweight standalone embed viewer for RDK.PG (v3 Static / Client API).
 * Supports URL query params (?preset, ?config, ?parser, ?file, ?asset, ?type, ?mode, ?bg, ?renderer, ?background, ?alpha, ?pip, ?ui, ?autoplay, ?expression, ?experimental, ?board, ?teleprompter, ?origin)
 * AND bidirectional window.postMessage commands via EmbedApiBridge.
 */
import { autoResolveModuleForDisc, loadCustomModulePair, loadPresetsCatalog } from './core/pluginHost.js';
import { RdkViewport3D } from './core/viewport3d.js';
import { RdkViewport2D } from './core/viewport2d.js';
import { buildUnifiedAssetCatalog } from './runtime/assetRegistry.js';
import { renderTranscriptView } from './core/transcriptView.js';
import { renderVideoUiView } from './core/mediaViews.js';
import { adaptSession } from './runtime/sessionAdapter.js';
import { EmbedApiBridge, HttpRangeFile, findAssetByQuery, isSafeHttpUrl, parseEmbedParams } from './runtime/embedApi.js';
import { metaSync } from './core/metaSync.js';

const $ = (id) => document.getElementById(id);
const params = parseEmbedParams();
document.documentElement.classList.add(`embed-background-${params.backgroundMode}`);
document.body.classList.add(`embed-background-${params.backgroundMode}`);
if (params.pip) document.body.classList.add('embed-pip');
let embedProgressSequence = 0;
const embedProgressTasks = new Map();

function renderEmbedProgress() {
  const progress = $('embed-header-progress');
  const label = $('embed-header-progress-label');
  const track = $('embed-header-progress-track');
  if (!progress || !label || !track) return;
  const text = Array.from(embedProgressTasks.values()).pop() || '';
  const active = Boolean(text);
  progress.classList.toggle('is-idle', !active);
  progress.setAttribute('aria-hidden', String(!active));
  label.textContent = text;
  if (active) track.setAttribute('aria-valuetext', text);
  else track.removeAttribute('aria-valuetext');
}

function beginEmbedProgress(label) {
  const id = ++embedProgressSequence;
  embedProgressTasks.set(id, label);
  renderEmbedProgress();
  return id;
}

function endEmbedProgress(id) {
  if (embedProgressTasks.delete(id)) renderEmbedProgress();
}

const parserProgressLabels = new Map([
  ['scanXaTracks', 'Escaneando pistas XA'],
  ['decodeSfxBank', 'Decodificando audio SPU'],
  ['decodeXaTrackToWavBlob', 'Decodificando audio XA'],
  ['loadImages', 'Cargando imágenes'],
  ['getS3D', 'Cargando modelo 3D'],
  ['loadM3D', 'Cargando animación 3D'],
  ['getWec', 'Cargando nivel 3D'],
  ['getM3A', 'Cargando pista M3A'],
]);

function trackEmbedParserSession(rawSession) {
  if (!rawSession || typeof rawSession !== 'object') return rawSession;
  const wrappedMethods = new Map();
  return new Proxy(rawSession, {
    get(target, property, receiver) {
      const method = Reflect.get(target, property, receiver);
      if (typeof method !== 'function') return method;
      const cached = wrappedMethods.get(property);
      if (cached?.method === method) return cached.wrapper;
      const wrapper = (...args) => {
        const result = Reflect.apply(method, target, args);
        if (!result || typeof result.then !== 'function') return result;
        const progressId = beginEmbedProgress(parserProgressLabels.get(property) || 'Procesando contenido');
        return Promise.resolve(result).finally(() => endEmbedProgress(progressId));
      };
      wrappedMethods.set(property, { method, wrapper });
      return wrapper;
    },
  });
}

if (params.ui === 'none') {
  document.body.classList.add('embed-ui-none');
}
if (!params.showOpen) {
  $('embed-open-full').hidden = true;
} else if (params.openUrl) {
  $('embed-open-full').href = params.openUrl;
}

const state = {
  configsIndexUrl: '',
  parsersBaseUrl: '',
  presets: [],
  moduleCtx: null,
  session: null,
  assets: [],
  images: [],
  audioTracks: [],
  activeView: '3d',
  activeImageIdx: 0,
  activeAudioIdx: 0,
  audioOpenToken: 0,
  audioVolume: 0.85,
  audioMuted: false,
  audioLoop: false,
  audioSeeking: false,
  objectUrls: [],
  viewport3D: null,
  viewport2D: null,
  spriteState: null,
};

function setStatus(title, sub = '', visible = true) {
  const box = $('embed-empty');
  if (title) $('embed-status-title').textContent = title;
  $('embed-status-sub').textContent = sub;
  box.classList.toggle('hidden', !visible);
}

function setAssetInfo(title, description = '') {
  const caption = $('embed-asset-caption');
  $('embed-asset-title').textContent = title || '';
  $('embed-asset-description').textContent = description || '';
  caption.hidden = !title;
  $('embed-asset-description').hidden = !description;
}

function assetDescription(asset) {
  const meta = typeof asset.meta === 'string'
    ? asset.meta
    : asset.meta && typeof asset.meta === 'object'
      ? Object.values(asset.meta)
        .filter((value) => typeof value === 'string' || typeof value === 'number')
        .join(' · ')
      : '';
  const format = String(asset.format || '').replace(/^\./, '');
  return [meta, format].filter(Boolean).join(' · ');
}

function showStage(kind) {
  state.activeView = kind;
  document.body.dataset.embedView = kind;
  $('embed-stage-3d').classList.toggle('active', kind === '3d');
  $('embed-stage-2d').classList.toggle('active', kind === '2d');
  $('embed-stage-audio').classList.toggle('active', kind === 'audio');
  $('embed-stage-reader')?.classList.toggle('active', kind === 'reader');
  $('embed-stage-video')?.classList.toggle('active', kind === 'video');
  $('embed-mode-bar').hidden = kind !== '3d';
  $('embed-2d-bar').hidden = kind !== '2d';
  if (kind === '3d') state.viewport3D?.resize();
  if (kind === '2d') state.viewport2D?.fit();
  bridge.emit('view-changed', { view: kind });
}

async function ensureViewport3D() {
  if (state.viewport3D) return state.viewport3D;
  const vp = new RdkViewport3D($('embed-vp3d'), {
    alphaCanvas: params.backgroundMode !== 'opaque',
    onHudUpdate: ({ selection }) => {
      if (selection && state.activeView === '3d') setAssetInfo(selection);
    },
  });
  await vp.init(params.renderer);
  if (params.mode) {
    vp.setRenderMode(params.mode);
    document.querySelectorAll('[data-embed-mode]').forEach((b) => {
      b.classList.toggle('active', b.dataset.embedMode === params.mode);
    });
  }
  if (params.backdrop) vp.setBackdropMode(params.backdrop);
  if (state.session) vp.setSession(state.session, state.moduleCtx?.config || {});
  state.viewport3D = vp;
  return vp;
}

function syncEmbedSpriteBar(spriteState) {
  state.spriteState = spriteState || null;
  const bar = $('embed-2d-anim-bar');
  const toggle = $('embed-2d-anim-toggle');
  const counter = $('embed-2d-anim-counter');
  const iconUse = $('embed-2d-anim-icon')?.querySelector('use');
  if (!bar) return;
  const animated = Boolean(spriteState && spriteState.frameCount > 1);
  bar.hidden = !animated;
  if (!animated) return;
  if (counter) counter.textContent = `${spriteState.frameIdx + 1} / ${spriteState.frameCount}`;
  if (toggle) toggle.setAttribute('aria-pressed', String(Boolean(spriteState.playing)));
  if (iconUse) iconUse.setAttribute('href', spriteState.playing ? '#i-pause' : '#i-play');
}

function ensureViewport2D() {
  if (state.viewport2D) return state.viewport2D;
  state.viewport2D = new RdkViewport2D($('embed-vp2d'), {
    transparentBackground: params.backgroundMode !== 'opaque',
    onSpriteFrameChange: syncEmbedSpriteBar,
  });
  return state.viewport2D;
}

function clearAudioUrls() {
  const el = $('embed-audio-el');
  el.pause();
  el.removeAttribute('src');
  el.load();
  for (const u of state.objectUrls) URL.revokeObjectURL(u);
  state.objectUrls = [];
}

async function loadModule({
  configUrl = '',
  configObject = null,
  parserUrl = '',
  expectedConfigSha = '',
  expectedParserSha = '',
}) {
  const progressId = beginEmbedProgress('Cargando módulo');
  try {
    setStatus('Loading module...', configUrl || parserUrl || 'custom metadata', true);
    const ctx = await loadCustomModulePair({
      configUrl,
      configObject,
      parserUrl,
      expectedConfigSha,
      expectedParserSha,
      allowExperimental: params.experimental,
    });
    state.moduleCtx = ctx;
    const link = $('embed-open-full');
    if (!params.openUrl && isSafeHttpUrl(configUrl)) {
      const q = new URLSearchParams({ config: configUrl });
      if (isSafeHttpUrl(parserUrl)) q.set('parser', parserUrl);
      q.set('renderer', params.renderer);
      if (params.experimental) q.set('experimental', '1');
      if (Number.isInteger(params.expression) && params.expression >= 0) q.set('expression', String(params.expression));
      if (params.board) q.set('board', params.board);
      if (params.teleprompter) q.set('teleprompter', '1');
      link.href = `./index.html?${q.toString()}`;
    }
    metaSync.sync({ config: ctx.config });
    bridge.emit('module-loaded', {
      gameId: ctx.config.game_id,
      title: ctx.config.title,
      parserId: ctx.plugin.id,
      runtime: ctx.runtime,
    });
    return ctx;
  } finally {
    endEmbedProgress(progressId);
  }
}

async function loadImageBlobFile(file) {
  const isRemote = Boolean(file?.isHttpRange && file?.url);
  const srcUrl = isRemote ? file.url : URL.createObjectURL(file);
  if (!isRemote) state.objectUrls.push(srcUrl);
  const img = new Image();
  if (isRemote) img.crossOrigin = 'anonymous';
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = () => reject(new Error('Failed to decode image file (check CORS if remote).'));
    img.src = srcUrl;
  });
  const cvs = document.createElement('canvas');
  cvs.width = img.naturalWidth || img.width;
  cvs.height = img.naturalHeight || img.height;
  cvs.getContext('2d').drawImage(img, 0, 0);
  state.images = [{ name: file.name, canvas: cvs }];
  state.activeImageIdx = 0;
  setStatus('', '', false);
  showStage('2d');
  ensureViewport2D().setImage(cvs);
  syncEmbedSpriteBar(null);
  setAssetInfo(file.name, `${cvs.width} × ${cvs.height} · Image`);
  $('embed-2d-counter').textContent = '1 / 1';
  bridge.emit('asset-opened', { kind: 'image', name: file.name });
}

async function loadAudioBlobFile(file) {
  const isRemote = Boolean(file?.isHttpRange && file?.url);
  const url = isRemote ? file.url : URL.createObjectURL(file);
  if (!isRemote) state.objectUrls.push(url);
  setStatus('', '', false);
  showStage('audio');
  const el = $('embed-audio-el');
  el.src = url;
  el.loop = state.audioLoop;
  el.muted = state.audioMuted;
  el.volume = state.audioVolume;
  $('embed-audio-title').textContent = file.name;
  $('embed-audio-meta').textContent = file.type || 'audio';
  $('embed-audio-counter').textContent = '1 / 1';
  state.audioTracks = [{
    id: `file:${file.name}`,
    kind: 'file',
    title: file.name,
    meta: file.type || 'audio',
    url,
  }];
  state.activeAudioIdx = 0;
  renderAudioTrackList();
  syncAudioDeck();
  setAssetInfo(file.name, file.type || 'Audio');
  if (params.autoplay) el.play().catch(reportAudioError);
  bridge.emit('asset-opened', { kind: 'audio', name: file.name });
}

async function mountFile(file) {
  if (!file) return;
  const progressId = beginEmbedProgress('Cargando archivo');
  try {
    await mountFileContent(file);
  } finally {
    endEmbedProgress(progressId);
  }
}

async function mountFileContent(file) {
  state.audioOpenToken++;
  clearAudioUrls();
  state.audioTracks = [];
  state.activeAudioIdx = 0;
  renderAudioTrackList();
  syncAudioDeck();

  // Direct standalone loose media support (zero module required)
  const lower = (file.name || '').toLowerCase();
  if (/\.(png|jpe?g|webp|gif|bmp)$/i.test(lower)) {
    await loadImageBlobFile(file);
    return;
  }
  if (/\.(wav|mp3|ogg|flac|m4a)$/i.test(lower)) {
    await loadAudioBlobFile(file);
    return;
  }

  if (!state.moduleCtx) {
    if (state.configsIndexUrl) {
      setStatus('Detecting disc...', file.name, true);
      const resolved = await autoResolveModuleForDisc(file, state.configsIndexUrl, state.parsersBaseUrl, {
        allowExperimental: params.experimental,
      });
      await loadModule({
        configUrl: resolved.configUrl,
        parserUrl: resolved.parserUrl,
        expectedConfigSha: resolved.expectedConfigSha,
        expectedParserSha: resolved.expectedParserSha,
      });
    } else {
      throw new Error('No module/config loaded. Pass ?preset=, ?config=&parser=, or send loadModule via postMessage.');
    }
  }

  const { plugin, config } = state.moduleCtx;
  if (!plugin.canMount(file, config)) {
    throw new Error(`Parser "${plugin.id}" rejected "${file.name}".`);
  }

  setStatus('Mounting...', file.name, true);
  const rawSession = await plugin.mount(file, config);
  const session = adaptSession(trackEmbedParserSession(rawSession), config);
  state.session = session;
  state.audioTracks = [];

  if (state.viewport3D) state.viewport3D.setSession(session, config);

  const catalog = await buildUnifiedAssetCatalog(session, null);
  state.assets = catalog.assets;
  state.images = catalog.images;

  bridge.emit('disc-loaded', {
    title: config.title,
    gameId: config.game_id,
    assetCount: state.assets.length,
    summary: session.summary || {},
  });

  // Resolve requested asset or pick automatically based on type
  const opened = await openAssetOrDefault(params.asset, params.type);
  if (!opened) {
    if (params.type === 'video') {
      setStatus('No videos found', `No playable .STR or video streams found in ${config.title}.`, true);
    } else if (params.type === 'audio') {
      setStatus('No audio tracks found', `Source: ${params.audioSource}.`, true);
    } else {
      setStatus('Mounted', `${config.title} · ${state.assets.length} assets`, true);
    }
  }
}

async function openImageIndex(idx) {
  if (!state.images.length) return false;
  const i = ((idx % state.images.length) + state.images.length) % state.images.length;
  state.activeImageIdx = i;
  const item = state.images[i];
  setStatus('', '', false);
  showStage('2d');
  const vp2 = ensureViewport2D();
  if (item.spriteAnim && Array.isArray(item.spriteAnim.frames) && item.spriteAnim.frames.length > 1) {
    vp2.setSpriteAnimation(item.spriteAnim, { autoPlay: true });
  } else {
    vp2.setImage(item.canvas);
    syncEmbedSpriteBar(null);
  }
  const w = item.canvas?.width || item.spriteAnim?.frames?.[0]?.w || 0;
  const h = item.canvas?.height || item.spriteAnim?.frames?.[0]?.h || 0;
  const dimensions = w && h ? `${w} × ${h}` : '';
  const description = item.meta && item.meta !== dimensions ? [dimensions, item.meta].filter(Boolean).join(' · ') : dimensions;
  setAssetInfo(item.name, description);
  $('embed-2d-counter').textContent = `${i + 1} / ${state.images.length}`;
  bridge.emit('asset-opened', {
    kind: 'image',
    name: item.name,
    index: i,
    total: state.images.length,
    animated: Boolean(item.spriteAnim?.frames?.length > 1),
  });
  return true;
}

function renderAudioTrackList() {
  const list = $('embed-audio-tracklist');
  if (!list) return;
  list.innerHTML = '';
  list.hidden = state.audioTracks.length === 0;
  $('embed-audio-counter').textContent = state.audioTracks.length
    ? `${state.activeAudioIdx + 1} / ${state.audioTracks.length}`
    : '0 / 0';
  state.audioTracks.forEach((track, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `track-row embed-audio-track${index === state.activeAudioIdx ? ' active' : ''}`;
    button.setAttribute('aria-pressed', String(index === state.activeAudioIdx));

    const icon = document.createElement('span');
    icon.className = 'track-icon';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('ic');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', index === state.activeAudioIdx && !$('embed-audio-el').paused ? '#i-pause' : '#i-play');
    svg.appendChild(use);
    icon.appendChild(svg);

    const main = document.createElement('span');
    main.className = 'track-main';
    const title = document.createElement('span');
    title.className = 'track-name';
    title.textContent = track.title;
    const meta = document.createElement('span');
    meta.className = 'track-sub';
    meta.textContent = track.meta || '';
    main.append(title, meta);

    const duration = document.createElement('span');
    duration.className = 'track-dur';
    duration.textContent = track.durationLabel || '—';
    button.append(icon, main, duration);
    button.addEventListener('click', () => {
      openAudioIndex(index, { autoplay: true }).catch(reportAudioError);
    });
    list.appendChild(button);
  });
}

function formatEmbedAudioTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function drawEmbedAudioWaveform(progress = 0) {
  const canvas = $('embed-deck-wave');
  const wrap = $('embed-deck-wave-wrap');
  if (!canvas || !wrap) return;
  const width = Math.max(120, wrap.clientWidth || 300);
  const height = Math.max(24, wrap.clientHeight || 36);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const targetWidth = Math.round(width * dpr);
  const targetHeight = Math.round(height * dpr);
  if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
    canvas.width = targetWidth;
    canvas.height = targetHeight;
  }
  const context = canvas.getContext('2d');
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, width, height);

  const ratio = Math.max(0, Math.min(1, progress));
  const split = width * ratio;
  const styles = getComputedStyle(document.documentElement);
  const accent = styles.getPropertyValue('--accent').trim() || '#f59e0b';
  const idle = styles.getPropertyValue('--wave-idle').trim() || '#334155';
  const foreground = styles.getPropertyValue('--text').trim() || '#f8fafc';
  const mid = height * 0.5;

  context.fillStyle = idle;
  context.fillRect(10, mid - 1.5, width - 20, 3);
  if (ratio > 0) {
    context.fillStyle = accent;
    context.fillRect(10, mid - 1.5, (width - 20) * ratio, 3);
  }
  if (ratio > 0 && ratio < 1) {
    context.fillStyle = foreground;
    context.fillRect(Math.max(0, Math.min(width - 2, split - 1)), 2, 2, height - 4);
  }
}

function syncAudioTrackRows() {
  const playing = !$('embed-audio-el').paused && !$('embed-audio-el').ended;
  $('embed-audio-counter').textContent = state.audioTracks.length
    ? `${state.activeAudioIdx + 1} / ${state.audioTracks.length}`
    : '0 / 0';
  document.querySelectorAll('.embed-audio-track').forEach((row, index) => {
    const active = index === state.activeAudioIdx;
    row.classList.toggle('active', active);
    row.setAttribute('aria-pressed', String(active));
    const use = row.querySelector('use');
    if (use) use.setAttribute('href', active && playing ? '#i-pause' : '#i-play');
  });
}

function syncAudioDeck() {
  const audio = $('embed-audio-el');
  const hasSource = Boolean(audio.currentSrc || audio.src);
  const playing = !audio.paused && !audio.ended;
  const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
  const current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  const progress = duration > 0 ? current / duration : 0;
  const playButton = $('embed-audio-play');
  const playIcon = $('embed-audio-play-icon')?.querySelector('use');
  const volumeIcon = $('embed-audio-volume-icon')?.querySelector('use');
  const seek = $('embed-deck-wave-wrap');

  playButton.disabled = !hasSource;
  playButton.title = playing ? 'Pausar' : 'Reproducir';
  playButton.setAttribute('aria-label', playButton.title);
  if (playIcon) playIcon.setAttribute('href', playing ? '#i-pause' : '#i-play');
  $('embed-audio-prev').disabled = state.audioTracks.length < 2;
  $('embed-audio-next').disabled = state.audioTracks.length < 2;
  $('embed-audio-loop').setAttribute('aria-pressed', String(state.audioLoop));
  $('embed-audio-mute').title = audio.muted || audio.volume === 0 ? 'Activar sonido' : 'Silenciar';
  $('embed-audio-mute').setAttribute('aria-label', $('embed-audio-mute').title);
  if (volumeIcon) volumeIcon.setAttribute('href', audio.muted || audio.volume === 0 ? '#i-volume-off' : '#i-volume');
  $('embed-audio-volume').value = String(audio.muted ? 0 : audio.volume);
  $('embed-audio-time').textContent = `${formatEmbedAudioTime(current)} / ${formatEmbedAudioTime(duration)}`;
  if (seek) seek.setAttribute('aria-valuenow', String(Math.round(progress * 100)));
  drawEmbedAudioWaveform(progress);
  syncAudioTrackRows();
}

function seekEmbedAudio(clientX) {
  const audio = $('embed-audio-el');
  const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
  const rect = $('embed-deck-wave-wrap').getBoundingClientRect();
  if (!duration || !rect.width) return;
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  audio.currentTime = duration * ratio;
}

function reportAudioError(error) {
  const message = error?.message || String(error);
  setStatus('Audio error', message, true);
  bridge.emit('error', { message });
}

async function prepareAudioTracksFromXa() {
  if (typeof state.session?.scanXaTracks !== 'function'
    || typeof state.session?.decodeXaTrackToWavBlob !== 'function') return;
  const tracks = (await state.session.scanXaTracks()) || [];
  state.audioTracks = tracks.map((track) => ({
    id: `xa:${track.ch}:${track.track}`,
    kind: 'xa',
    source: track,
    title: `XA CH${track.ch} #${String(track.track).padStart(2, '0')}`,
    meta: `${track.sectors} sectors · Stereo XA · ${track.durationS}s`,
    durationLabel: formatEmbedAudioTime(track.durationS),
    filename: `XA_CH${track.ch}_${track.track}.wav`,
    url: null,
    loadingPromise: null,
  }));
}

async function prepareAudioTracksFromBanks() {
  if (!state.session?.listSfxBanks) return;
  const banks = state.session.listSfxBanks() || [];
  if (!banks.length) return;
  const res = await state.session.decodeSfxBank(banks[0]);
  if (!res?.wavs?.length) return;
  state.audioTracks = res.wavs.map((w) => ({
    id: `sfx:${banks[0].name}:${w.idx}`,
    kind: 'sfx',
    title: `${banks[0].name} #${String(w.idx).padStart(2, '0')}`,
    meta: `${w.hz}Hz · ${w.durationS}s · ${w.hash}`,
    durationLabel: formatEmbedAudioTime(w.durationS),
    filename: `${banks[0].name}_${String(w.idx).padStart(2, '0')}.wav`,
    pcm: w.pcm,
    hz: w.hz,
    url: null,
    loadingPromise: null,
  }));
}

async function prepareAudioTracks() {
  if (state.audioTracks.length) return;
  if (params.audioSource === 'xa') {
    await prepareAudioTracksFromXa();
  } else {
    await prepareAudioTracksFromBanks();
    if (!state.audioTracks.length && params.audioSource === 'auto') {
      await prepareAudioTracksFromXa();
    }
  }
  renderAudioTrackList();
}

async function openAudioIndex(idx, { autoplay = params.autoplay } = {}) {
  await prepareAudioTracks();
  if (!state.audioTracks.length) return false;
  const i = ((idx % state.audioTracks.length) + state.audioTracks.length) % state.audioTracks.length;
  const tr = state.audioTracks[i];
  const el = $('embed-audio-el');
  if (state.activeAudioIdx === i && tr.url && el.src === tr.url) {
    if (autoplay) {
      if (el.ended) el.currentTime = 0;
      if (el.paused) el.play().catch(reportAudioError);
      else el.pause();
    }
    return true;
  }
  if (state.activeAudioIdx === i && tr.loadingPromise) return true;
  const openToken = ++state.audioOpenToken;
  state.activeAudioIdx = i;
  syncAudioTrackRows();
  $('embed-audio-title').textContent = tr.title;
  $('embed-audio-meta').textContent = tr.meta;
  $('embed-audio-counter').textContent = `${i + 1} / ${state.audioTracks.length}`;
  setAssetInfo(tr.title, tr.meta || 'Audio track');
  if (!tr.url) {
    const progressId = beginEmbedProgress('Decodificando audio');
    try {
      if (!tr.loadingPromise) {
        tr.loadingPromise = (async () => {
          const blob = tr.kind === 'xa'
            ? await state.session.decodeXaTrackToWavBlob(tr.source)
            : state.session.pcmToWavBlob(tr.pcm, 1, tr.hz);
          tr.url = URL.createObjectURL(blob);
          state.objectUrls.push(tr.url);
        })().finally(() => { tr.loadingPromise = null; });
      }
      await tr.loadingPromise;
    } finally {
      endEmbedProgress(progressId);
    }
  }
  if (openToken !== state.audioOpenToken || !tr.url) return false;
  setStatus('', '', false);
  showStage('audio');
  el.src = tr.url;
  el.loop = state.audioLoop;
  el.muted = state.audioMuted;
  el.volume = state.audioVolume;
  $('embed-audio-title').textContent = tr.title;
  $('embed-audio-meta').textContent = tr.meta;
  $('embed-audio-counter').textContent = `${i + 1} / ${state.audioTracks.length}`;
  syncAudioDeck();
  if (autoplay) el.play().catch(reportAudioError);
  bridge.emit('asset-opened', {
    kind: 'audio',
    name: tr.title,
    index: i,
    total: state.audioTracks.length,
    source: tr.kind,
  });
  return true;
}

async function openReaderStage({ boardId = '', mode = '' } = {}) {
  const readerEl = $('embed-reader-root');
  if (!readerEl || !state.session?.caps?.plotsuite) return false;
  setStatus('', '', false);
  showStage('reader');
  renderTranscriptView(readerEl, {
    session: state.session,
    config: state.moduleCtx?.config || {},
    initialBoardId: boardId || params.board || '',
    initialMode: mode || (params.teleprompter ? 'teleprompter' : 'reader'),
  });
  setAssetInfo(state.session.summary?.title || 'PLOTBook', state.session.summary?.author || 'Reader');
  bridge.emit('asset-opened', { kind: 'transcript', name: state.session.summary?.title || 'PLOTBook' });
  return true;
}

async function openVideoStage(targetAsset = null) {
  const bgSession = state.session?.raw || state.session;
  if (!bgSession || typeof bgSession.listVideos !== 'function') return false;
  const videos = (await bgSession.listVideos()) || [];
  if (!videos.length) return false;
  setStatus('', '', false);
  showStage('video');
  const labels = {
    'video.noDisc': 'Load a disc or connect a module.',
    'video.noConfig': 'No videos declared.',
    'video.readyModule': 'Ready',
    'video.pendingModule': 'Pending',
    'video.export': 'Export',
    'video.exportWebm': 'WebM (video+audio)',
    'video.exportWav': 'WAV (audio)',
    'video.exportFramePng': 'Frame (.png)',
    'video.exportFramesZip': 'Frames (.zip)',
    'video.exporting': 'Exporting',
    'video.exportDone': 'Exported',
    'video.exportError': 'Export error',
    'video.cancelExport': 'Cancel export',
    'video.exportCancelled': 'Export cancelled',
    'video.decoding': 'Decoding video…',
    'video.decodeError': 'Unable to decode video frame.',
    'video.fullscreen': 'Fullscreen',
    'video.exitFullscreen': 'Exit fullscreen',
    'video.speed': 'Playback speed',
    'video.audioChannel': 'Audio channel',
    'video.volume': 'Volume',
    'video.inspectFrame': 'Inspect frame',
    'video.pip': 'Picture-in-Picture',
  };
  const strList = $('embed-video-str-list');
  await renderVideoUiView(
    {
      strMeta: $('embed-video-meta'),
      strList,
      bsMeta: $('embed-video-bs-meta'),
      bsList: $('embed-video-bs-list'),
      demoMeta: $('embed-video-demo-meta'),
      demoList: $('embed-video-demo-list'),
    },
    {
      session: state.session,
      config: state.moduleCtx?.config || {},
      objectUrls: state.objectUrls,
      t: (k) => labels[k] || k,
    }
  );
  const desired = targetAsset?.name || targetAsset?.ref?.name || params.asset || '';
  if (desired && typeof strList?._selectVideoByName === 'function') {
    strList._selectVideoByName(desired);
  }
  setAssetInfo(desired || videos[0]?.name || 'Video', `${videos.length} · ${state.moduleCtx?.config?.title || ''}`.trim());
  bridge.emit('asset-opened', { kind: 'video', name: desired || videos[0]?.name || '' });
  return true;
}

async function openAsset(asset) {
  if (!asset) return false;
  if (asset.kind === 'transcript' || asset.kind === 'note') {
    return openReaderStage({ boardId: asset.ref?.boardId || asset.ref?.id || '' });
  }
  if (asset.kind === 'video') {
    return openVideoStage(asset);
  }
  if (asset.kind === 'model3d') {
    setStatus('', '', false);
    showStage('3d');
    const vp = await ensureViewport3D();
    vp.resize();
    await vp.showS3D(asset.ref);
    setAssetInfo(asset.name, assetDescription(asset));
    bridge.emit('asset-opened', { kind: 'model3d', name: asset.name });
    return true;
  }
  if (asset.kind === 'anim3d') {
    setStatus('', '', false);
    showStage('3d');
    const vp = await ensureViewport3D();
    vp.resize();
    await vp.showM3D(asset.ref);
    if (Number.isInteger(params.expression) && params.expression >= 0) {
      vp.setMaterialTrackState({ actorKey: asset.ref, expression: params.expression });
    }
    setAssetInfo(asset.name, assetDescription(asset));
    bridge.emit('asset-opened', { kind: 'anim3d', name: asset.name });
    return true;
  }
  if (asset.kind === 'level') {
    setStatus('', '', false);
    showStage('3d');
    const vp = await ensureViewport3D();
    vp.resize();
    await vp.showWec(asset.ref, null);
    setAssetInfo(asset.name, assetDescription(asset));
    bridge.emit('asset-opened', { kind: 'level', name: asset.name });
    return true;
  }
  if (asset.kind === 'image') {
    const idx = state.images.indexOf(asset.ref || asset);
    return openImageIndex(idx >= 0 ? idx : 0);
  }
  if (asset.kind === 'audio') {
    return openAudioIndex(params.audioTrackIndex);
  }
  return false;
}

async function openAssetOrDefault(query, type = 'auto') {
  if (type === 'video') return openVideoStage(query ? { name: query } : null);
  if (type === 'reader' || state.session?.caps?.plotsuite) {
    if (type !== '2d' && type !== 'audio' && type !== '3d') {
      return openReaderStage({ boardId: query || params.board || '' });
    }
  }
  if (query) {
    const match = findAssetByQuery(state.assets, query);
    if (match) return openAsset(match);
  }
  if (type === '2d') return openImageIndex(0);
  if (type === 'audio') return openAudioIndex(params.audioTrackIndex);
  const first3d = state.assets.find((a) => a.kind === 'model3d' || a.kind === 'anim3d' || a.kind === 'level');
  if (first3d) return openAsset(first3d);
  if (state.images.length) return openImageIndex(0);
  return openAudioIndex(0);
}

const bridge = new EmbedApiBridge({
  allowedOrigin: params.allowedOrigin,
  handlers: {
    loadModule: async ({ configUrl, parserUrl, configObject }) => {
      const ctx = await loadModule({ configUrl, parserUrl, configObject });
      return { gameId: ctx.config.game_id, title: ctx.config.title, runtime: ctx.runtime };
    },
    loadCustomMetadata: async ({ configJson, configObject, parserUrl }) => {
      const obj = configObject || (typeof configJson === 'string' ? JSON.parse(configJson) : null);
      const ctx = await loadModule({ configObject: obj, parserUrl });
      return { gameId: ctx.config.game_id, title: ctx.config.title, runtime: ctx.runtime };
    },
    loadFile: async ({ file, url, name }) => {
      if (file instanceof File || file instanceof Blob) {
        const f = file instanceof File ? file : new File([file], name || 'upload.bin');
        await mountFile(f);
        return { mounted: f.name, assets: state.assets.length };
      }
      if (file instanceof ArrayBuffer) {
        const f = new File([file], name || 'buffer.bin');
        await mountFile(f);
        return { mounted: f.name, assets: state.assets.length };
      }
      if (url) {
        const remote = await HttpRangeFile.open(url, { name });
        await mountFile(remote);
        return { mounted: remote.name, size: remote.size, ranged: Boolean(remote.isHttpRange), assets: state.assets.length };
      }
      throw new Error('loadFile requires { file } (File/Blob/ArrayBuffer) or { url }.');
    },
    openAsset: async ({ asset, type }) => {
      const ok = await openAssetOrDefault(asset, type || 'auto');
      return { opened: ok };
    },
    setRenderMode: async ({ mode }) => {
      if (!state.viewport3D) return { ok: false };
      state.viewport3D.setRenderMode(mode);
      document.querySelectorAll('[data-embed-mode]').forEach((b) => {
        b.classList.toggle('active', b.dataset.embedMode === mode);
      });
      return { ok: true, mode };
    },
    setCameraPreset: async ({ preset }) => {
      state.viewport3D?.setCameraPreset(preset);
      return { ok: true, preset };
    },
    setBackdrop: async ({ backdrop }) => {
      state.viewport3D?.setBackdropMode(backdrop);
      return { ok: true, backdrop };
    },
    setView: async ({ view }) => {
      if (view === 'video') return { ok: false, view, reason: 'not-supported' };
      const v = view === '2d' || view === 'audio' || view === 'reader' ? view : '3d';
      if (v === 'reader') await openReaderStage({});
      else showStage(v);
      return { ok: true, view: v };
    },
    openBoard: async ({ boardId, teleprompter }) => {
      const ok = await openReaderStage({ boardId, mode: teleprompter ? 'teleprompter' : 'reader' });
      return { ok };
    },
    setTeleprompter: async ({ enabled }) => {
      const ok = await openReaderStage({ mode: enabled ? 'teleprompter' : 'reader' });
      return { ok };
    },
    setExpression: async ({ expression = null, actorKey = null } = {}) => {
      const vp = state.viewport3D;
      if (!vp) return { ok: false };
      const res = vp.setMaterialTrackState({
        actorKey: actorKey ?? vp.activeAnimatedModel?.item,
        expression,
      });
      return { ok: Boolean(res), result: res };
    },
    setMaterialTrack: async ({ eyes, mouth, autoBlink, tracks, actorKey = null, expression = null } = {}) => {
      const vp = state.viewport3D;
      if (!vp) return { ok: false };
      const res = vp.setMaterialTrackState({
        eyes,
        mouth,
        autoBlink,
        tracks,
        actorKey: actorKey ?? vp.activeAnimatedModel?.item,
        expression,
      });
      return { ok: Boolean(res), result: res };
    },
    setAnimPlaying: async ({ playing = true } = {}) => {
      if (!state.viewport3D) return { ok: false };
      state.viewport3D.setAnimationPlaying(Boolean(playing));
      return { ok: true, playing: Boolean(playing) };
    },
    setAnimFrame: async ({ frame = 0 } = {}) => {
      if (!state.viewport3D) return { ok: false };
      state.viewport3D.setAnimFrame(Number(frame) || 0);
      return { ok: true, frame: Number(frame) || 0 };
    },
    setSpritePlaying: async ({ playing = true } = {}) => {
      if (!state.viewport2D) return { ok: false };
      state.viewport2D.setSpritePlaying(Boolean(playing));
      return { ok: true, playing: Boolean(playing) };
    },
    setSpriteFrame: async ({ frame = 0 } = {}) => {
      if (!state.viewport2D) return { ok: false };
      state.viewport2D.setSpriteFrame(Number(frame) || 0);
      return { ok: true, frame: Number(frame) || 0 };
    },
    listAssets: async () => {
      const list = state.assets.map(({ id, kind, format, source, name, meta, role }) => ({
        id, kind, format, source, name, meta, role: role || 'play',
      }));
      bridge.emit('assets-list', { assets: list });
      return list;
    },
  },
});

function wireUI() {
  document.querySelectorAll('[data-embed-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-embed-mode]').forEach((b) => b.classList.toggle('active', b === btn));
      state.viewport3D?.setRenderMode(btn.dataset.embedMode);
    });
  });
  $('embed-reset-cam').addEventListener('click', () => state.viewport3D?.fitCamera());
  $('embed-2d-prev').addEventListener('click', () => openImageIndex(state.activeImageIdx - 1));
  $('embed-2d-next').addEventListener('click', () => openImageIndex(state.activeImageIdx + 1));
  $('embed-2d-anim-toggle')?.addEventListener('click', () => {
    const vp2 = state.viewport2D;
    if (!vp2 || !vp2.spriteAnim) return;
    vp2.setSpritePlaying(!vp2.spritePlaying);
  });
  $('embed-audio-prev').addEventListener('click', () => openAudioIndex(state.activeAudioIdx - 1, { autoplay: true }).catch(reportAudioError));
  $('embed-audio-next').addEventListener('click', () => openAudioIndex(state.activeAudioIdx + 1, { autoplay: true }).catch(reportAudioError));
  $('embed-audio-play').addEventListener('click', () => {
    const audio = $('embed-audio-el');
    if (audio.paused) audio.play().catch(reportAudioError);
    else audio.pause();
  });
  $('embed-audio-loop').addEventListener('click', () => {
    state.audioLoop = !state.audioLoop;
    $('embed-audio-el').loop = state.audioLoop;
    syncAudioDeck();
  });
  $('embed-audio-mute').addEventListener('click', () => {
    const audio = $('embed-audio-el');
    if (audio.muted || audio.volume === 0) {
      audio.muted = false;
      if (audio.volume === 0) audio.volume = state.audioVolume || 0.85;
    } else {
      state.audioVolume = audio.volume;
      audio.muted = true;
    }
    state.audioMuted = audio.muted;
    syncAudioDeck();
  });
  $('embed-audio-volume').addEventListener('input', (event) => {
    const audio = $('embed-audio-el');
    audio.volume = Number(event.currentTarget.value);
    if (audio.volume > 0) state.audioVolume = audio.volume;
    audio.muted = false;
    state.audioMuted = false;
    syncAudioDeck();
  });

  const audio = $('embed-audio-el');
  ['loadedmetadata', 'timeupdate', 'play', 'pause', 'ended', 'volumechange'].forEach((eventName) => {
    audio.addEventListener(eventName, syncAudioDeck);
  });
  const seek = $('embed-deck-wave-wrap');
  seek.addEventListener('pointerdown', (event) => {
    state.audioSeeking = true;
    seek.setPointerCapture(event.pointerId);
    seekEmbedAudio(event.clientX);
  });
  seek.addEventListener('pointermove', (event) => {
    if (state.audioSeeking) seekEmbedAudio(event.clientX);
  });
  const stopSeeking = () => { state.audioSeeking = false; };
  seek.addEventListener('pointerup', stopSeeking);
  seek.addEventListener('pointercancel', stopSeeking);
  seek.addEventListener('keydown', (event) => {
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    if (!duration) return;
    if (event.key === 'ArrowLeft') audio.currentTime = Math.max(0, audio.currentTime - 5);
    else if (event.key === 'ArrowRight') audio.currentTime = Math.min(duration, audio.currentTime + 5);
    else if (event.key === 'Home') audio.currentTime = 0;
    else if (event.key === 'End') audio.currentTime = duration;
    else return;
    event.preventDefault();
  });

  const fileInput = $('embed-file-input');
  $('embed-choose-file').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const f = fileInput.files?.[0];
    if (!f) return;
    try { await mountFile(f); } catch (err) { setStatus('Error', err.message, true); bridge.emit('error', { message: err.message }); }
  });

  const root = $('embed-root');
  root.addEventListener('dragover', (e) => { e.preventDefault(); root.classList.add('drag'); });
  root.addEventListener('dragleave', () => root.classList.remove('drag'));
  root.addEventListener('drop', async (e) => {
    e.preventDefault();
    root.classList.remove('drag');
    const f = e.dataTransfer?.files?.[0];
    if (!f) return;
    try { await mountFile(f); } catch (err) { setStatus('Error', err.message, true); bridge.emit('error', { message: err.message }); }
  });

  window.addEventListener('resize', () => {
    state.viewport3D?.resize();
    if (state.activeView === '2d') state.viewport2D?.fit();
  });
  window.addEventListener('beforeunload', () => {
    bridge.dispose();
    state.viewport2D?.dispose();
    clearAudioUrls();
  });
}

async function boot() {
  wireUI();
  const cat = await loadPresetsCatalog('./presets.json');
  state.presets = cat.presets;
  state.configsIndexUrl = cat.configsIndexUrl;
  state.parsersBaseUrl = cat.parsersBaseUrl;

  bridge.emit('ready', {
    params: {
      presetId: params.presetId,
      type: params.type,
      asset: params.asset,
      hasFile: Boolean(params.fileUrl),
    },
  });

  if (params.fileUrlRejected) {
    setStatus('Invalid file URL', 'Only http(s) URLs are allowed.', true);
    return;
  }

  try {
    if (params.configUrl) {
      await loadModule({ configUrl: params.configUrl, parserUrl: params.parserUrl });
    } else if (params.presetId) {
      const p = state.presets.find((x) => x.id === params.presetId);
      if (p) await loadModule({ configUrl: p.config_url, parserUrl: p.parser_url });
      else throw new Error(`Preset "${params.presetId}" not found.`);
    }

    if (params.fileUrl) {
      setStatus('Opening remote file...', params.fileUrl, true);
      const remoteFile = await HttpRangeFile.open(params.fileUrl);
      await mountFile(remoteFile);
    } else if (state.moduleCtx) {
      setStatus(state.moduleCtx.config.title, 'Drop a file or send loadFile via postMessage', true);
    }
  } catch (err) {
    setStatus('Error', err.message, true);
    bridge.emit('error', { message: err.message });
  }
}

boot();
