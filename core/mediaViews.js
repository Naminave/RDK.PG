/**
 * 2D Texture/Sprite grid (passing filtered list + index for Prev/Next lightbox navigation),
 * Worker-backed SPU ADPCM / Stereo XA audio browser with crisp peak waveforms,
 * and forward-compatible UI / Video (.STR, .BS, demo_input) view layer for RDK.PG.
 */

import {
  exportBsScreensToZip,
  exportCanvasToPng,
  exportDemoInputToJson,
  exportDemoInputToTxt,
  exportFramesToZip,
  exportStrToAviMjpeg,
  exportStrToWebm,
  triggerBlobDownload,
} from '../editor/exporters.js';
import { createStrAudioStreamPlayer } from './strAudioStream.js';
import {
  ASR_MODELS,
  SUBTITLE_ENGINES,
  computeEffectiveCueWindow,
  computeTypeSpanTokens,
  computeTypewriterVisibleText,
  cuesToPlotTranscriptDB,
  cuesToSrt,
  cuesToVtt,
  findActiveCuesWithTiming,
  getEngineAvailability,
  isFirefoxBrowser,
  isRtlLanguage,
  streamTranscribeAndTranslateAudioBlob,
  translateCues,
  warmNativeTranslator,
} from './videoSubtitles.js';

export function renderImagesView(gridEl, items, filterKind = 'all', query = '', { onInspect, emptyText = '' } = {}) {
  gridEl.innerHTML = '';
  const q = query.trim().toLowerCase();
  const shown = items.filter(it => (filterKind === 'all' || it.kind === filterKind) && (!q || it.name.toLowerCase().includes(q)));
  if (!shown.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state-inline';
    empty.textContent = emptyText || 'No matching images.';
    gridEl.appendChild(empty);
    return 0;
  }
  const frag = document.createDocumentFragment();
  shown.forEach((it, idx) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'img-card' + (it.wide ? ' wide' : '');
    const cvsWrap = document.createElement('div');
    cvsWrap.className = 'img-card-media';
    const cvs = it.canvas.cloneNode(true);
    cvs.getContext('2d').drawImage(it.canvas, 0, 0);
    cvsWrap.appendChild(cvs);
    const cap = document.createElement('div');
    cap.className = 'cap';
    cap.textContent = it.name;
    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = it.meta || it.kind;
    card.append(cvsWrap, cap, sub);
    if (typeof onInspect === 'function') {
      card.addEventListener('click', () => onInspect(it, { list: shown, index: idx }));
    }
    frag.appendChild(card);
  });
  gridEl.appendChild(frag);
  return shown.length;
}

const ASSET_KIND_ICONS = {
  model3d: '#i-box',
  anim3d: '#i-layers',
  level: '#i-layers',
  image: '#i-image',
  ui: '#i-image',
  video: '#i-video',
  script: '#i-code',
  audio: '#i-audio',
  transcript: '#i-book',
  note: '#i-list',
};

/**
 * Unified Resources Assets explorer (Grid density & List view).
 * Renders real canvas previews for images, lazy textured 3D PNG thumbnails via a shared
 * AssetPreviewRenderer (single WebGL context), and format icons for levels/anim/audio.
 */
function scheduleIdle(fn, timeout = 160) {
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(() => fn(), { timeout });
    return () => window.cancelIdleCallback?.(id);
  }
  const id = setTimeout(fn, 32);
  return () => clearTimeout(id);
}

/**
 * Cancels any pending lazy thumbnail observers/queues attached to a Library grid.
 */
export function cancelAssetPreviews(gridEl) {
  if (!gridEl) return;
  gridEl._runToken = (gridEl._runToken || 0) + 1;
  if (typeof gridEl._scrollCleanup === 'function') {
    gridEl._scrollCleanup();
    gridEl._scrollCleanup = null;
  }
  if (gridEl._assetObs) {
    gridEl._assetObs.disconnect();
    gridEl._assetObs = null;
  }
  if (typeof gridEl._cancelCustomIdle === 'function') {
    gridEl._cancelCustomIdle();
    gridEl._cancelCustomIdle = null;
  }
  gridEl._customQueue = [];
  gridEl._customQueuedIds = null;
}

/**
 * Unified Resources Assets explorer (Grid density & List view).
 * Renders lazy thumbnails (cached WebP blob URLs for images/.BS/.STR, shared low-power WebGL
 * previews for .S3D) strictly during idle slices so the 3D viewport and UI stay responsive.
 */
export function renderUnifiedAssetsView(
  gridEl,
  assets = [],
  {
    filterKind = 'all',
    filterSource = 'all',
    query = '',
    viewMode = 'grid',
    previewRenderer = null,
    viewport = null,
    onOpenAsset,
    onInspectImage,
    emptyText = '',
  } = {}
) {
  cancelAssetPreviews(gridEl);
  previewRenderer?.cancelPending?.();
  const runToken = gridEl._runToken || 1;

  gridEl.innerHTML = '';
  gridEl.classList.toggle('list-view', viewMode === 'list');

  const q = query.trim().toLowerCase();
  const shown = assets.filter((it) => {
    if (filterSource !== 'all' && (it.source || 'Resources') !== filterSource) return false;
    if (filterKind !== 'all' && it.kind !== filterKind) return false;
    if (!q) return true;
    return (
      String(it.name || '').toLowerCase().includes(q) ||
      String(it.format || '').toLowerCase().includes(q) ||
      String(it.badge || '').toLowerCase().includes(q) ||
      String(it.meta || '').toLowerCase().includes(q) ||
      String(it.source || '').toLowerCase().includes(q)
    );
  });

  if (!shown.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state-inline';
    empty.textContent = emptyText || 'No matching assets.';
    gridEl.appendChild(empty);
    return { shown: 0, total: assets.length };
  }

  const filteredImages = shown
    .filter((it) => it.kind === 'image' && (it.canvas || typeof it.getThumbnail === 'function'))
    .map((it) => (it.ref?.canvas ? it.ref : it));
  const lazyJobs = [];
  const frag = document.createDocumentFragment();

  const applyDataUrl = (mediaEl, dataUrl, altText) => {
    if (!mediaEl || !mediaEl.isConnected || !dataUrl) return;
    const oldPlaceholder = mediaEl.querySelector('.asset-preview-placeholder');
    if (oldPlaceholder) oldPlaceholder.remove();
    let img = mediaEl.querySelector('img.asset-preview-img');
    if (!img) {
      img = document.createElement('img');
      img.className = 'asset-preview-img';
      img.decoding = 'async';
      img.loading = 'lazy';
      mediaEl.prepend(img);
    }
    img.alt = altText || '';
    img.src = dataUrl;
  };

  for (const it of shown) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'img-card';
    card.dataset.assetId = it.id;

    const media = document.createElement('div');
    media.className = `img-card-media asset-kind-${it.kind || 'misc'}`;

    const cachedUrl = previewRenderer?.getCached?.(it.id);
    if (cachedUrl) {
      const img = document.createElement('img');
      img.className = 'asset-preview-img';
      img.decoding = 'async';
      img.alt = it.name || '';
      img.src = cachedUrl;
      media.appendChild(img);
    } else {
      const ph = document.createElement('div');
      ph.className = `asset-preview-placeholder kind-${it.kind || 'misc'}`;
      ph.innerHTML = `<svg class="ic"><use href="${ASSET_KIND_ICONS[it.kind] || '#i-box'}"/></svg>`;
      media.appendChild(ph);

      if (it.kind === 'image' && it.canvas) {
        lazyJobs.push({ el: card, mediaEl: media, item: it, mode: 'image' });
      } else if (typeof it.getThumbnail === 'function') {
        lazyJobs.push({ el: card, mediaEl: media, item: it, mode: 'custom' });
      } else if (it.kind === 'model3d' && previewRenderer && viewport?.buildStandaloneS3DPreview) {
        lazyJobs.push({ el: card, mediaEl: media, item: it, mode: 's3d' });
      }
    }

    const body = document.createElement('div');
    body.className = 'asset-card-body';
    const cap = document.createElement('div');
    cap.className = 'cap';
    cap.textContent = it.name || it.id;
    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = it.meta || it.format || it.kind;
    body.append(cap, sub);

    const badge = it.badge || it.format;
    const badgeEl = badge ? document.createElement('span') : null;
    if (badgeEl) {
      badgeEl.className = 'asset-badge' + (it.warn ? ' warn' : '');
      badgeEl.textContent = badge;
    }

    if (viewMode === 'list') {
      card.append(media, body);
      if (badgeEl) card.appendChild(badgeEl);
    } else {
      if (badgeEl) media.appendChild(badgeEl);
      card.append(media, body);
    }

    card.addEventListener('click', () => {
      if (it.kind === 'image' && (it.canvas || typeof it.getThumbnail === 'function') && typeof onInspectImage === 'function') {
        const imgObj = it.ref?.canvas ? it.ref : it;
        const idx = filteredImages.indexOf(imgObj);
        onInspectImage(imgObj, { list: filteredImages, index: idx >= 0 ? idx : 0 });
        return;
      }
      if (typeof onOpenAsset === 'function') onOpenAsset(it);
    });
    frag.appendChild(card);
  }

  gridEl.appendChild(frag);

  // Serial idle queue for image / .BS / .STR previews so decoding never spikes the main thread,
  // with viewport-priority ordering (most recent visible first) and offscreen cancellation.
  const customQueue = [];
  const customQueuedIds = new Set();
  gridEl._customQueue = customQueue;
  gridEl._customQueuedIds = customQueuedIds;
  let customRunning = false;
  let scrollPaused = false;
  let obs = null;
  const jobByEl = lazyJobs.length ? new Map(lazyJobs.map((j) => [j.el, j])) : null;

  const markJobDone = (job) => {
    job.done = true;
    if (obs && jobByEl?.has(job.el)) {
      obs.unobserve(job.el);
      jobByEl.delete(job.el);
    }
  };

  const pumpCustomQueue = () => {
    if (customRunning || scrollPaused || gridEl._runToken !== runToken || !customQueue.length) return;
    customRunning = true;
    const step = async () => {
      if (scrollPaused || gridEl._runToken !== runToken || !customQueue.length) {
        customRunning = false;
        gridEl._cancelCustomIdle = null;
        return;
      }
      let job = null;
      while (customQueue.length) {
        const cand = customQueue.shift();
        customQueuedIds.delete(cand.item.id);
        if (!cand.done && cand.inView && cand.mediaEl.isConnected) {
          job = cand;
          break;
        }
      }
      if (!job) {
        customRunning = false;
        gridEl._cancelCustomIdle = null;
        return;
      }
      try {
        if (job.mode === 'image' && job.item.canvas) {
          const cached = previewRenderer?.cacheCanvas
            ? await previewRenderer.cacheCanvas(job.item.id, job.item.canvas)
            : null;
          if (gridEl._runToken !== runToken || !job.mediaEl.isConnected) return;
          if (cached) {
            applyDataUrl(job.mediaEl, cached, job.item.name);
          } else {
            const ph = job.mediaEl.querySelector('.asset-preview-placeholder');
            if (ph) ph.remove();
            const cvs = job.item.canvas.cloneNode(true);
            cvs.getContext('2d').drawImage(job.item.canvas, 0, 0);
            job.mediaEl.prepend(cvs);
          }
          markJobDone(job);
        } else if (job.mode === 'custom') {
          const res = await job.item.getThumbnail();
          if (gridEl._runToken !== runToken || !res || !job.mediaEl.isConnected) return;
          if (typeof res === 'string') {
            applyDataUrl(job.mediaEl, res, job.item.name);
          } else if (res && typeof res === 'object' && typeof res.getContext === 'function' && res.width && res.height) {
            if (!job.item.canvas) job.item.canvas = res;
            const cached = previewRenderer?.cacheCanvas
              ? await previewRenderer.cacheCanvas(job.item.id, res)
              : null;
            if (gridEl._runToken !== runToken || !job.mediaEl.isConnected) return;
            if (cached) {
              applyDataUrl(job.mediaEl, cached, job.item.name);
            } else {
              const ph = job.mediaEl.querySelector('.asset-preview-placeholder');
              if (ph) ph.remove();
              job.mediaEl.prepend(res);
            }
          }
          markJobDone(job);
        }
      } catch {
        // Ignore single preview failure
      } finally {
        if (!scrollPaused && gridEl._runToken === runToken && customQueue.length) {
          gridEl._cancelCustomIdle = scheduleIdle(step, 140);
        } else {
          customRunning = false;
          gridEl._cancelCustomIdle = null;
        }
      }
    };
    gridEl._cancelCustomIdle = scheduleIdle(step, 100);
  };

  if (lazyJobs.length && typeof IntersectionObserver === 'function') {
    const scrollRoot = gridEl.parentElement || null;
    if (scrollRoot) {
      let settleTimer = null;
      const onScroll = () => {
        if (gridEl._runToken !== runToken) return;
        scrollPaused = true;
        previewRenderer?.setPaused?.(true);
        if (typeof gridEl._cancelCustomIdle === 'function') {
          gridEl._cancelCustomIdle();
          gridEl._cancelCustomIdle = null;
        }
        customRunning = false;
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
          settleTimer = null;
          if (gridEl._runToken !== runToken) return;
          scrollPaused = false;
          previewRenderer?.setPaused?.(false);
          pumpCustomQueue();
        }, 90);
      };
      scrollRoot.addEventListener('scroll', onScroll, { passive: true });
      gridEl._scrollCleanup = () => {
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
        scrollRoot.removeEventListener('scroll', onScroll);
        previewRenderer?.setPaused?.(false);
      };
    }

    obs = new IntersectionObserver(
      (entries) => {
        if (gridEl._runToken !== runToken) return;
        const orderedEntries = entries.slice().sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        const visibleCustomJobs = [];
        for (const entry of orderedEntries) {
          const job = jobByEl.get(entry.target);
          if (!job || job.done) continue;

          if (!entry.isIntersecting) {
            job.inView = false;
            if (customQueuedIds.has(job.item.id)) {
              customQueuedIds.delete(job.item.id);
              const idx = customQueue.indexOf(job);
              if (idx >= 0) customQueue.splice(idx, 1);
            }
            if (job.mode === 's3d') previewRenderer?.dequeue?.(job.item.id);
            continue;
          }

          job.inView = true;
          if (job.mode === 'image' || job.mode === 'custom') {
            if (customQueuedIds.has(job.item.id)) {
              const existingIdx = customQueue.indexOf(job);
              if (existingIdx >= 0) customQueue.splice(existingIdx, 1);
            } else {
              customQueuedIds.add(job.item.id);
            }
            visibleCustomJobs.push(job);
          } else if (job.mode === 's3d') {
            const getSharedTex = previewRenderer?.getCachedTexture
              ? (pg, clut, makeCanvasFn) => previewRenderer.getCachedTexture(`${pg}:${clut}`, makeCanvasFn)
              : null;
            previewRenderer.enqueue(
              job.item.id,
              () => viewport.buildStandaloneS3DPreview(job.item.ref, getSharedTex),
              (dataUrl) => {
                if (gridEl._runToken === runToken) {
                  applyDataUrl(job.mediaEl, dataUrl, job.item.name);
                  markJobDone(job);
                }
              },
              {
                priority: true,
                shouldRun: () => gridEl._runToken === runToken && job.inView && job.mediaEl.isConnected,
              }
            );
          }
        }
        if (visibleCustomJobs.length) {
          customQueue.unshift(...visibleCustomJobs);
          pumpCustomQueue();
        }
      },
      { root: scrollRoot, rootMargin: '60px' }
    );
    gridEl._assetObs = obs;
    for (const j of lazyJobs) obs.observe(j.el);
  }

  return { shown: shown.length, total: assets.length };
}

export function renderSfxBanks(containerEl, countEl, session, banks, objectUrls, workerPool = null, { onSelectTrack, registerTrack } = {}) {
  containerEl.innerHTML = '';
  countEl.textContent = String(banks.length);
  const frag = document.createDocumentFragment();
  for (const bank of banks) {
    const det = document.createElement('details');
    det.className = 'group-box';
    const sum = document.createElement('summary');
    const title = document.createElement('span');
    title.className = 'summary-title';
    title.textContent = bank.name;
    const meta = document.createElement('span');
    meta.className = 'tree-meta';
    meta.textContent = 'click to decode';
    sum.append(title, meta);
    const body = document.createElement('div');
    det.append(sum, body);

    let loaded = false;
    det.addEventListener('toggle', async () => {
      if (!det.open || loaded) return;
      loaded = true;
      meta.textContent = 'decoding...';
      try {
        const res = await session.decodeSfxBank(bank);
        if (!res) { meta.textContent = 'unsupported'; return; }
        meta.textContent = `${res.wavs.length} samples`;
        const listFrag = document.createDocumentFragment();
        for (const w of res.wavs) {
          const track = {
            id: `sfx:${bank.name}:${w.idx}`,
            title: `${bank.name} #${String(w.idx).padStart(2, '0')}`,
            meta: `${w.hz}Hz · ${w.hash}`,
            durationLabel: `${w.durationS}s`,
            filename: `${bank.name}_${String(w.idx).padStart(2, '0')}.wav`,
            url: null,
            peaks: null,
            loadingPromise: null,
            async ensureLoaded() {
              if (this.url) return this;
              if (!this.loadingPromise) {
                this.loadingPromise = (async () => {
                  const blob = workerPool
                    ? await workerPool.pcmToWavBlob(w.pcm, 1, w.hz, session.pcmToWavBlob)
                    : session.pcmToWavBlob(w.pcm, 1, w.hz);
                  this.url = URL.createObjectURL(blob);
                  objectUrls.push(this.url);
                  return this;
                })().finally(() => { this.loadingPromise = null; });
              }
              return this.loadingPromise;
            },
            async ensurePeaks(bins = 96) {
              if (this.peaks) return this.peaks;
              if (workerPool) {
                this.peaks = await workerPool.computeAudioPeaks(w.pcm, 1, bins);
              }
              return this.peaks;
            },
          };

          const row = document.createElement('button');
          row.type = 'button';
          row.className = 'track-row';
          row.dataset.trackId = track.id;

          const icon = document.createElement('span');
          icon.className = 'track-icon';
          icon.innerHTML = '<svg class="ic"><use href="#i-play"/></svg>';

          const main = document.createElement('div');
          main.className = 'track-main';
          const name = document.createElement('span');
          name.className = 'track-name';
          name.textContent = `#${String(w.idx).padStart(2, '0')} · ${w.hash}`;
          const sub = document.createElement('span');
          sub.className = 'track-sub';
          sub.textContent = `${w.hz}Hz · SPU ADPCM`;
          main.append(name, sub);

          const dur = document.createElement('span');
          dur.className = 'track-dur';
          dur.textContent = `${w.durationS}s`;

          row.append(icon, main, dur);
          track.rowEl = row;
          if (typeof registerTrack === 'function') registerTrack(track);
          row.addEventListener('click', () => {
            if (typeof onSelectTrack === 'function') onSelectTrack(track);
          });
          listFrag.appendChild(row);
        }
        body.appendChild(listFrag);
      } catch (err) {
        meta.textContent = err.message;
      }
    });
    frag.appendChild(det);
  }
  containerEl.appendChild(frag);
}

export function renderXaTracks(containerEl, session, tracks, objectUrls, { onSelectTrack, registerTrack, workerPool = null } = {}) {
  containerEl.innerHTML = '';
  const bgSession = session?.raw || session;
  const frag = document.createDocumentFragment();

  const distinctSources = [...new Set(tracks.map((tr) => tr.sourcePath || '').filter(Boolean))];
  const groupBySource = distinctSources.length > 1;
  const buildRow = (tr) => {
    const srcName = tr.sourcePath ? tr.sourcePath.split(/[\\/]/).pop() : '';
    const srcKey = tr.sourcePath ? String(tr.sourcePath).toUpperCase().replace(/[^A-Z0-9._-]+/g, '_') : '';
    const chLabel = tr.channels === 1 ? 'Mono' : 'Stereo';
    const rateLabel = tr.sampleRate ? ` · ${tr.sampleRate} Hz` : '';
    const fmtLabel = `XA ${chLabel}${rateLabel}`;
    const safeFilePrefix = srcName ? `${srcName.replace(/\.[^.]+$/, '')}_` : 'XA_';
    const track = {
      id: srcKey ? `xa:${srcKey}:${tr.ch}:${tr.track}` : `xa:${tr.ch}:${tr.track}`,
      title: srcName ? `${srcName} · CH${tr.ch} #${tr.track}` : `XA CH${tr.ch} #${tr.track}`,
      meta: `${tr.sectors} sec · ${fmtLabel}`,
      durationLabel: `~${tr.durationS}s`,
      filename: `${safeFilePrefix}CH${tr.ch}_${tr.track}.wav`,
      url: null,
      peaks: null,
      loadingPromise: null,
      async ensureLoaded() {
        if (this.url) return this;
        if (!this.loadingPromise) {
          this.loadingPromise = (async () => {
            let blob = null;
            if (workerPool?.active && typeof bgSession?.readXaTrackRaw === 'function') {
              try {
                const res = await workerPool.decodeXaTrackToWavWithPeaks(bgSession, tr);
                if (res?.blob) {
                  blob = res.blob;
                  if (res.peaks) this.peaks = res.peaks;
                }
              } catch { /* fall back to session decoder */ }
            }
            if (!blob) blob = await bgSession.decodeXaTrackToWavBlob(tr);
            this.url = URL.createObjectURL(blob);
            objectUrls.push(this.url);
            return this;
          })().finally(() => { this.loadingPromise = null; });
        }
        return this.loadingPromise;
      },
      async ensurePeaks() { return this.peaks; },
    };

    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'track-row';
    row.dataset.trackId = track.id;

    const icon = document.createElement('span');
    icon.className = 'track-icon';
    icon.innerHTML = '<svg class="ic"><use href="#i-play"/></svg>';

    const main = document.createElement('div');
    main.className = 'track-main';
    const name = document.createElement('span');
    name.className = 'track-name';
    name.textContent = srcName && !groupBySource ? `${srcName} · CH${tr.ch} #${tr.track}` : `CH${tr.ch} #${tr.track}`;
    const sub = document.createElement('span');
    sub.className = 'track-sub';
    sub.textContent = `${tr.sectors} sec · ${fmtLabel}`;
    main.append(name, sub);

    const dur = document.createElement('span');
    dur.className = 'track-dur';
    dur.textContent = `~${tr.durationS}s`;

    row.append(icon, main, dur);
    track.rowEl = row;
    if (typeof registerTrack === 'function') registerTrack(track);
    row.addEventListener('click', () => {
      if (typeof onSelectTrack === 'function') onSelectTrack(track);
    });
    return row;
  };

  if (groupBySource) {
    const groups = new Map();
    for (const tr of tracks) {
      const key = tr.sourcePath || 'XA';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(tr);
    }
    let first = true;
    for (const [srcPath, list] of groups.entries()) {
      const det = document.createElement('details');
      det.className = 'bank-group';
      det.open = first;
      first = false;
      const sum = document.createElement('summary');
      const title = document.createElement('span');
      title.textContent = srcPath;
      const meta = document.createElement('span');
      meta.className = 'muted';
      const firstTr = list[0];
      const modeLbl = firstTr?.channels === 1 ? 'Mono' : 'Stereo';
      const hzLbl = firstTr?.sampleRate ? ` ${firstTr.sampleRate} Hz` : '';
      meta.textContent = `${list.length} tracks · ${modeLbl}${hzLbl}`;
      sum.append(title, meta);
      const body = document.createElement('div');
      body.className = 'bank-body';
      for (const tr of list) body.appendChild(buildRow(tr));
      det.append(sum, body);
      frag.appendChild(det);
    }
  } else {
    for (const tr of tracks) frag.appendChild(buildRow(tr));
  }
  containerEl.appendChild(frag);
}

/**
 * Forward-compatible UI / Video layer for RDK.PG.
 * Consumes optional session hooks when provided by RDK.PG.Modules:
 *   - Videos (.STR): session.listVideos(), session.decodeVideoToBlob(item) | session.decodeVideoFrame(item, idx)
 *   - Bitstream Screens (.BS): session.listBsScreens(), session.decodeBsScreen(item)
 *   - Demo Input: session.listDemoInputs() | session.loadDemoInput(entry)
 */
export async function renderVideoUiView(containers, {
  session,
  config,
  objectUrls,
  t,
  onInspectImage,
  workerPool = null,
  experimentalVideoText = false,
  onSelectMedia = null,
}) {
  const { strList, strMeta, bsList, bsMeta, demoList, demoMeta } = containers;
  const mediaStage = document.getElementById('video-media-stage');
  // Clean up any active STR playback timers or BS IntersectionObservers from previous renders.
  if (typeof strList._cleanup === 'function') {
    strList._cleanup();
    strList._cleanup = null;
  }
  if (bsList._bsObs) {
    bsList._bsObs.disconnect();
    bsList._bsObs = null;
  }
  const cleanups = [];
  strList._cleanup = () => {
    for (const fn of cleanups) {
      try { fn(); } catch { /* ignore */ }
    }
  };

  strList.classList.remove('has-video-deck', 'is-fullscreen-layout', 'playlist-hidden');
  strList.innerHTML = '';
  if (mediaStage) {
    const danglingSidebar = mediaStage.querySelector('#left-video-sidebar');
    if (danglingSidebar) {
      const anchor = document.getElementById('left-audio-sidebar') || document.getElementById('left-hierarchy');
      const leftPane = document.getElementById('pane-left');
      if (anchor?.parentElement) anchor.after(danglingSidebar);
      else if (leftPane) leftPane.appendChild(danglingSidebar);
      danglingSidebar.hidden = !document.getElementById('view-video')?.classList.contains('active');
    }
    mediaStage.classList.remove('has-media-deck', 'is-fullscreen-layout', 'playlist-hidden');
    mediaStage.replaceChildren();
  }
  bsList.innerHTML = '';
  demoList.innerHTML = '';

  const uiCfg = config?.ui_and_video || null;
  if (!session && !uiCfg) {
    strMeta.textContent = '0';
    bsMeta.textContent = '—';
    demoMeta.textContent = '—';
    const note = document.createElement('div');
    note.className = 'empty-state-inline';
    note.textContent = t('video.noDisc');
    strList.appendChild(note.cloneNode(true));
    bsList.appendChild(note.cloneNode(true));
    demoList.appendChild(note);
    return;
  }

  const fmtTime = (s) => {
    const sec = Math.max(0, Number(s) || 0);
    const m = Math.floor(sec / 60);
    const r = Math.floor(sec % 60);
    return `${m}:${String(r).padStart(2, '0')}`;
  };

  const bgSession = session?.raw || session;
  let bsCancelled = false;
  let cancelBsIdle = null;
  cleanups.push(() => {
    bsCancelled = true;
    if (typeof cancelBsIdle === 'function') cancelBsIdle();
  });

  // 1) FMV Videos (.STR) — ONE shared Video Deck + compact playlist (mirrors Audio Deck)
  strList._selectVideoByName = null;
  const hasStrApi = Boolean(bgSession && typeof bgSession.listVideos === 'function');
  const cfgVideos = Array.isArray(uiCfg?.videos) ? uiCfg.videos : [];
  if (hasStrApi) {
    const videos = (await bgSession.listVideos()) || [];
    strMeta.textContent = `${videos.length} · ${t('video.readyModule')}`;
    if (!videos.length) {
      strList.appendChild(makeEmptyRow(t('video.noConfig')));
    } else {
      const canBlob = typeof bgSession.decodeVideoToBlob === 'function';
      const canFrame = typeof bgSession.decodeVideoFrame === 'function';
      const canAudio = typeof bgSession.decodeVideoAudioToWavBlob === 'function';

      if (!canBlob && !canFrame) {
        for (const v of videos) {
          strList.appendChild(makeDeclarativeRow(v.name || v.path || 'video.str', t('video.pendingModule')));
        }
      } else {
        // Single shared deck mounted once; clicking any row loads into it.
        const deck = document.createElement('div');
        deck.className = 'video-deck';
        const deckPlaceholder = document.createElement('div');
        deckPlaceholder.className = 'video-deck-placeholder';
        deckPlaceholder.hidden = true;

        const deckHead = document.createElement('div');
        deckHead.className = 'video-deck-head';
        const deckInfo = document.createElement('div');
        deckInfo.className = 'video-deck-info';
        const deckTitle = document.createElement('span');
        deckTitle.className = 'video-deck-title';
        deckTitle.textContent = '—';
        const deckMeta = document.createElement('span');
        deckMeta.className = 'video-deck-meta';
        deckInfo.append(deckTitle, deckMeta);

        const deckTools = document.createElement('div');
        deckTools.className = 'video-deck-tools';

        const exportSelect = document.createElement('select');
        exportSelect.className = 'video-export-select';
        exportSelect.setAttribute('aria-label', t('video.export'));
        exportSelect.title = t('video.export');
        const fillExportOptions = (hasAudio, hasSubs = false) => {
          exportSelect.innerHTML = '';
          const opts = [
            ['', `${t('video.export')}…`],
            ['webm', t('video.exportWebm')],
            ['avi-mjpeg', t('video.exportAviMjpeg')],
            ['png', t('video.exportFramePng')],
            ['frames-zip', t('video.exportFramesZip')],
          ];
          if (hasAudio) opts.splice(3, 0, ['wav', t('video.exportWav')]);
          if (hasSubs) {
            opts.push(['srt', 'Subtitles (.SRT)']);
            opts.push(['vtt', 'Subtitles (.VTT)']);
            opts.push(['plot-transcript', 'PLOTTranscript (.JSON)']);
          }
          for (const [val, label] of opts) {
            const o = document.createElement('option');
            o.value = val;
            o.textContent = label;
            exportSelect.appendChild(o);
          }
          exportSelect.value = '';
        };
        fillExportOptions(canAudio, false);

        const audioChSelect = document.createElement('select');
        audioChSelect.className = 'video-ch-select';
        audioChSelect.hidden = true;
        audioChSelect.title = t('video.audioChannel');
        audioChSelect.setAttribute('aria-label', t('video.audioChannel'));

        const muteBtn = document.createElement('button');
        muteBtn.type = 'button';
        muteBtn.className = 'btn compact icon-btn';
        muteBtn.title = t('video.volume');
        muteBtn.setAttribute('aria-label', 'Toggle audio mute');
        muteBtn.innerHTML = '<svg class="ic"><use href="#i-volume"/></svg>';
        const muteUseEl = muteBtn.querySelector('use');

        let inspectBtn = null;
        if (typeof onInspectImage === 'function') {
          inspectBtn = document.createElement('button');
          inspectBtn.type = 'button';
          inspectBtn.className = 'btn compact icon-btn';
          inspectBtn.title = t('video.inspectFrame');
          inspectBtn.setAttribute('aria-label', t('video.inspectFrame'));
          inspectBtn.innerHTML = '<svg class="ic"><use href="#i-image"/></svg>';
        }

        const fullscreenBtn = document.createElement('button');
        fullscreenBtn.type = 'button';
        fullscreenBtn.className = 'btn compact icon-btn';
        fullscreenBtn.title = t('video.fullscreen');
        fullscreenBtn.setAttribute('aria-label', t('video.fullscreen'));
        fullscreenBtn.setAttribute('aria-pressed', 'false');
        fullscreenBtn.innerHTML = '<svg class="ic"><use href="#i-maximize"/></svg>';
        const fullscreenUseEl = fullscreenBtn.querySelector('use');

        const pipBtn = document.createElement('button');
        pipBtn.type = 'button';
        pipBtn.className = 'btn compact icon-btn';
        pipBtn.title = t('video.pip');
        pipBtn.setAttribute('aria-label', t('video.pip'));
        pipBtn.setAttribute('aria-pressed', 'false');
        pipBtn.innerHTML = '<svg class="ic"><use href="#i-pip"/></svg>';

        const playlistToggleBtn = document.createElement('button');
        playlistToggleBtn.type = 'button';
        playlistToggleBtn.className = 'btn compact icon-btn';
        playlistToggleBtn.title = t('video.toggleList');
        playlistToggleBtn.setAttribute('aria-label', t('video.toggleList'));
        playlistToggleBtn.setAttribute('aria-pressed', 'true');
        playlistToggleBtn.innerHTML = '<svg class="ic"><use href="#i-list"/></svg>';
        const fsTarget = mediaStage || strList;
        let playlistVisibleInFullscreen = true;
        let leftPaneOpenState = !document.getElementById('workbench')?.classList.contains('no-left');
        const syncListToggleBtn = (visible) => {
          const isOpen = Boolean(visible);
          playlistToggleBtn.classList.toggle('active', isOpen);
          playlistToggleBtn.setAttribute('aria-pressed', String(isOpen));
        };
        const syncPlaylistHiddenState = (hidden) => {
          const nextHidden = Boolean(hidden);
          const inFs = isFullscreen || document.fullscreenElement === fsTarget;
          if (inFs) {
            fsTarget.classList.toggle('playlist-hidden', nextHidden);
            playlistVisibleInFullscreen = !nextHidden;
            syncListToggleBtn(!nextHidden);
          } else {
            fsTarget.classList.remove('playlist-hidden');
            syncListToggleBtn(leftPaneOpenState);
          }
        };
        syncListToggleBtn(leftPaneOpenState);
        const onLeftPaneChanged = (ev) => {
          if (typeof ev?.detail?.open === 'boolean') {
            leftPaneOpenState = ev.detail.open;
            if (!(isFullscreen || document.fullscreenElement === fsTarget)) {
              syncListToggleBtn(leftPaneOpenState);
            }
          }
        };
        window.addEventListener('rdk-pg:left-pane-changed', onLeftPaneChanged);
        cleanups.push(() => window.removeEventListener('rdk-pg:left-pane-changed', onLeftPaneChanged));

        const cancelExportBtn = document.createElement('button');
        cancelExportBtn.type = 'button';
        cancelExportBtn.className = 'btn compact icon-btn';
        cancelExportBtn.title = t('video.cancelExport');
        cancelExportBtn.setAttribute('aria-label', t('video.cancelExport'));
        cancelExportBtn.innerHTML = '<svg class="ic"><use href="#i-x"/></svg>';
        cancelExportBtn.hidden = true;
        let exportAbortController = null;
        cancelExportBtn.addEventListener('click', () => {
          exportAbortController?.abort();
        });
        cleanups.push(() => {
          exportAbortController?.abort();
          exportAbortController = null;
        });

        deckTools.append(audioChSelect, exportSelect, cancelExportBtn);
        if (inspectBtn) deckTools.appendChild(inspectBtn);
        deckTools.append(fullscreenBtn, pipBtn, playlistToggleBtn);
        deckHead.append(deckInfo, deckTools);

        const screen = document.createElement('div');
        screen.className = 'str-screen';
        const canvasHost = document.createElement('canvas');
        canvasHost.width = 320;
        canvasHost.height = 240;
        const nativeVideoEl = document.createElement('video');
        nativeVideoEl.controls = true;
        nativeVideoEl.playsInline = true;
        nativeVideoEl.hidden = true;
        const subtitleOverlay = document.createElement('div');
        subtitleOverlay.className = 'str-subtitle-overlay';
        subtitleOverlay.title = 'Drag to reposition · Double-click to reset';
        subtitleOverlay.setAttribute('aria-label', 'Subtitle overlay (drag to reposition, double-click to reset)');
        subtitleOverlay.hidden = true;
        screen.append(canvasHost, nativeVideoEl, subtitleOverlay);

        const subtitleBar = document.createElement('div');
        subtitleBar.className = 'str-subtitle-bar';
        let videoTextEnabled = Boolean(experimentalVideoText);
        subtitleBar.hidden = !videoTextEnabled;

        const subAsrSelect = document.createElement('select');
        subAsrSelect.className = 'str-sub-select';
        subAsrSelect.title = '1. Reconocimiento de voz (ASR): convierte el audio del video a texto';
        subAsrSelect.setAttribute('aria-label', '1. Speech recognition model (ASR)');
        const SUB_ASR_KEY = 'rdk.pg.subtitleAsr';
        let selectedSubAsr = (() => {
          try { return localStorage.getItem(SUB_ASR_KEY) || 'tinyasr'; } catch { return 'tinyasr'; }
        })();
        for (const asr of ASR_MODELS) {
          const o = document.createElement('option');
          o.value = asr.id;
          o.textContent = `${asr.shortLabel} (${asr.approxSize})`;
          subAsrSelect.appendChild(o);
        }
        if (![...subAsrSelect.options].some((o) => o.value === selectedSubAsr)) {
          selectedSubAsr = 'tinyasr';
        }
        subAsrSelect.value = selectedSubAsr;

        const subEngineSelect = document.createElement('select');
        subEngineSelect.className = 'str-sub-select';
        subEngineSelect.title = '2. Motor de traducción: traduce el texto transcrito al idioma elegido';
        subEngineSelect.setAttribute('aria-label', '2. Translation engine');
        const subTargetLang = 'es';
        const SUB_ENGINE_KEY = 'rdk.pg.subtitleEngine';
        let selectedSubEngine = (() => {
          try { return localStorage.getItem(SUB_ENGINE_KEY) || ''; } catch { return ''; }
        })();
        for (const eng of SUBTITLE_ENGINES) {
          const avail = getEngineAvailability(eng.id, { sourceLang: 'en', targetLang: subTargetLang });
          const o = document.createElement('option');
          o.value = eng.id;
          const statusTag = avail.available
            ? eng.approxSize
            : (avail.reason === 'firefox-unexposed' ? 'Chrome/Edge only' : 'N/A');
          o.textContent = `${eng.shortLabel} (${statusTag})`;
          if (!avail.available) o.disabled = true;
          subEngineSelect.appendChild(o);
        }
        if (!selectedSubEngine || ![...subEngineSelect.options].some((o) => o.value === selectedSubEngine && !o.disabled)) {
          const firstAvail = [...subEngineSelect.options].find((o) => !o.disabled);
          selectedSubEngine = firstAvail ? firstAvail.value : 'bergamot';
        }
        subEngineSelect.value = selectedSubEngine;

        const subModeSelect = document.createElement('select');
        subModeSelect.className = 'str-sub-select';
        subModeSelect.title = '3. Idioma mostrado en los subtítulos';
        subModeSelect.setAttribute('aria-label', '3. Subtitle display language');
        for (const [val, label] of [['es', 'ES'], ['en', 'EN'], ['both', 'EN+ES']]) {
          const o = document.createElement('option');
          o.value = val;
          o.textContent = label;
          subModeSelect.appendChild(o);
        }
        subModeSelect.value = 'es';

        const subRunBtn = document.createElement('button');
        subRunBtn.type = 'button';
        subRunBtn.className = 'btn compact str-sub-btn';
        subRunBtn.textContent = 'CC · Translate';

        const syncSubtitleModeUi = () => {
          const skipTr = subModeSelect.value === 'en';
          subEngineSelect.disabled = skipTr;
          if (!subtitleBusy) {
            subRunBtn.textContent = skipTr ? 'CC · Transcribe' : 'CC · Translate';
          }
        };

        const subStatusEl = document.createElement('span');
        subStatusEl.className = 'str-sub-status';
        const isSubDevDiagOn = () => {
          try { return localStorage.getItem('rdk.pg.devDiag') === '1'; } catch { return false; }
        };
        let lastSubStatusMsg = 'Experimental';
        let lastSubStatusDetail = '';
        const applySubStatusUi = (msg, { detail = '', level = 'info' } = {}) => {
          const base = String(msg ?? '');
          const extra = String(detail ?? '').trim();
          lastSubStatusMsg = base;
          lastSubStatusDetail = extra;
          const verbose = isSubDevDiagOn();
          subStatusEl.classList.toggle('is-verbose', verbose);
          subtitleBar.classList.toggle('is-verbose', verbose);
          const rendered = verbose && extra ? `${base} — ${extra}` : base;
          subStatusEl.textContent = rendered;
          subStatusEl.title = extra ? `${base}\n${extra}` : base;
          if (verbose && (base || extra)) {
            const fn = level === 'error' ? console.error : (level === 'warn' ? console.warn : console.info);
            fn?.(`[RDK.PG SubDiag] ${rendered}`);
          }
        };
        const setSubStatus = (msg, opts = undefined) => {
          applySubStatusUi(msg, opts);
        };
        const onDevDiagChange = () => applySubStatusUi(lastSubStatusMsg, { detail: lastSubStatusDetail });
        window.addEventListener('rdk-pg:dev-diag-change', onDevDiagChange);
        cleanups.push(() => window.removeEventListener('rdk-pg:dev-diag-change', onDevDiagChange));
        setSubStatus('Experimental');

        subtitleBar.append(subAsrSelect, subEngineSelect, subModeSelect, subRunBtn, subStatusEl);

        const controls = document.createElement('div');
        controls.className = 'str-controls';

        const prevBtn = document.createElement('button');
        prevBtn.type = 'button';
        prevBtn.className = 'btn compact icon-btn';
        prevBtn.title = 'Previous video';
        prevBtn.setAttribute('aria-label', 'Previous video');
        prevBtn.innerHTML = '<svg class="ic"><use href="#i-chev-l"/></svg>';
        prevBtn.disabled = videos.length <= 1;

        const playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.className = 'btn primary compact icon-btn str-play-btn';
        playBtn.title = 'Play / Pause';
        playBtn.setAttribute('aria-label', 'Play or pause video');
        playBtn.innerHTML = '<svg class="ic"><use href="#i-play"/></svg>';
        const playUseEl = playBtn.querySelector('use');

        const nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'btn compact icon-btn';
        nextBtn.title = 'Next video';
        nextBtn.setAttribute('aria-label', 'Next video');
        nextBtn.innerHTML = '<svg class="ic"><use href="#i-chev-r"/></svg>';
        nextBtn.disabled = videos.length <= 1;

        const loopBtn = document.createElement('button');
        loopBtn.type = 'button';
        loopBtn.className = 'btn compact icon-btn';
        loopBtn.title = 'Loop';
        loopBtn.setAttribute('aria-label', 'Loop video');
        loopBtn.innerHTML = '<svg class="ic"><use href="#i-repeat"/></svg>';

        const scrubRow = document.createElement('div');
        scrubRow.className = 'str-scrub-row';
        const scrub = document.createElement('input');
        scrub.type = 'range';
        scrub.className = 'str-scrub';
        scrub.min = '0';
        scrub.max = '0';
        scrub.value = '0';
        scrub.setAttribute('aria-label', 'Video frame');

        const timeRow = document.createElement('div');
        timeRow.className = 'str-time-row';
        const curTimeLabel = document.createElement('span');
        curTimeLabel.className = 'str-time';
        curTimeLabel.textContent = '0:00';
        const frameCounterLabel = document.createElement('span');
        frameCounterLabel.className = 'str-frame-counter';
        frameCounterLabel.textContent = '0/0';
        const durTimeLabel = document.createElement('span');
        durTimeLabel.className = 'str-time';
        durTimeLabel.textContent = '0:00';
        timeRow.append(curTimeLabel, frameCounterLabel, durTimeLabel);
        scrubRow.append(scrub, timeRow);

        playBtn.classList.add('str-play-btn');
        const speedSelect = document.createElement('select');
        speedSelect.className = 'video-speed-select';
        speedSelect.title = t('video.speed');
        speedSelect.setAttribute('aria-label', t('video.speed'));
        for (const r of [0.5, 1, 1.25, 1.5, 2]) {
          const o = document.createElement('option');
          o.value = String(r);
          o.textContent = `${r}×`;
          if (r === 1) o.selected = true;
          speedSelect.appendChild(o);
        }

        const volWrap = document.createElement('div');
        volWrap.className = 'str-vol-wrap';
        const volSlider = document.createElement('input');
        volSlider.type = 'range';
        volSlider.className = 'str-vol-slider';
        volSlider.min = '0';
        volSlider.max = '1';
        volSlider.step = '0.05';
        volSlider.value = '1';
        volSlider.setAttribute('aria-label', t('video.volume'));
        volSlider.style.setProperty('--seek-progress', '100%');
        volWrap.append(muteBtn, volSlider);

        const transportRow = document.createElement('div');
        transportRow.className = 'str-transport-row';
        const transportLeft = document.createElement('div');
        transportLeft.className = 'str-transport-side';
        transportLeft.appendChild(speedSelect);
        const transportCenter = document.createElement('div');
        transportCenter.className = 'str-transport-center';
        transportCenter.append(prevBtn, playBtn, nextBtn, loopBtn);
        const transportRight = document.createElement('div');
        transportRight.className = 'str-transport-side is-right';
        transportRight.appendChild(volWrap);
        transportRow.append(transportLeft, transportCenter, transportRight);

        controls.append(scrubRow, transportRow);
        screen.appendChild(controls);
        deck.append(deckHead, screen, subtitleBar);

        let controlsHideTimer = null;
        const syncControlsHeightVar = () => {
          const h = controls.hidden
            ? 0
            : Math.max(0, Math.round(controls.getBoundingClientRect().height || controls.offsetHeight || 0));
          deck.style.setProperty('--str-controls-h', `${h || 82}px`);
        };
        let controlsResizeObs = null;
        if (typeof ResizeObserver === 'function') {
          controlsResizeObs = new ResizeObserver(syncControlsHeightVar);
          controlsResizeObs.observe(controls);
        }
        const showDeckControls = () => {
          deck.classList.remove('controls-hidden');
          syncControlsHeightVar();
          if (controlsHideTimer) clearTimeout(controlsHideTimer);
          controlsHideTimer = null;
        };
        const scheduleDeckControlsHide = () => {
          syncControlsHeightVar();
          if (isCoarsePointer || deck.matches(':focus-within')) return;
          if (deck.matches(':hover')) return;
          if (controlsHideTimer) clearTimeout(controlsHideTimer);
          controlsHideTimer = setTimeout(() => {
            if (!deck.matches(':hover') && !deck.matches(':focus-within')) {
              deck.classList.add('controls-hidden');
            }
          }, 2200);
        };
        const subDragOffset = { dx: 0, dy: 0 };
        let subDragState = null;
        const applySubtitleOffset = () => {
          const sw = screen.clientWidth || 320;
          const sh = screen.clientHeight || 240;
          const maxDx = Math.max(24, sw * 0.42);
          const minDy = -Math.max(40, sh - 96);
          const maxDy = 48;
          subDragOffset.dx = Math.max(-maxDx, Math.min(maxDx, subDragOffset.dx));
          subDragOffset.dy = Math.max(minDy, Math.min(maxDy, subDragOffset.dy));
          subtitleOverlay.style.setProperty('--sub-dx', `${Math.round(subDragOffset.dx)}px`);
          subtitleOverlay.style.setProperty('--sub-dy', `${Math.round(subDragOffset.dy)}px`);
        };
        subtitleOverlay.addEventListener('pointerdown', (ev) => {
          if (ev.button !== 0 && ev.pointerType === 'mouse') return;
          ev.stopPropagation();
          showDeckControls();
          subDragState = {
            pointerId: ev.pointerId,
            startX: ev.clientX,
            startY: ev.clientY,
            origDx: subDragOffset.dx,
            origDy: subDragOffset.dy,
          };
          subtitleOverlay.classList.add('is-dragging');
          try { subtitleOverlay.setPointerCapture?.(ev.pointerId); } catch { /* ignore */ }
        });
        subtitleOverlay.addEventListener('pointermove', (ev) => {
          if (!subDragState || ev.pointerId !== subDragState.pointerId) return;
          subDragOffset.dx = subDragState.origDx + (ev.clientX - subDragState.startX);
          subDragOffset.dy = subDragState.origDy + (ev.clientY - subDragState.startY);
          applySubtitleOffset();
        });
        const endSubtitleDrag = (ev) => {
          if (!subDragState || (ev && ev.pointerId !== subDragState.pointerId)) return;
          try { subtitleOverlay.releasePointerCapture?.(subDragState.pointerId); } catch { /* ignore */ }
          subDragState = null;
          subtitleOverlay.classList.remove('is-dragging');
          scheduleDeckControlsHide();
        };
        subtitleOverlay.addEventListener('pointerup', endSubtitleDrag);
        subtitleOverlay.addEventListener('pointercancel', endSubtitleDrag);
        subtitleOverlay.addEventListener('click', (ev) => ev.stopPropagation());
        subtitleOverlay.addEventListener('dblclick', (ev) => {
          ev.stopPropagation();
          subDragOffset.dx = 0;
          subDragOffset.dy = 0;
          applySubtitleOffset();
        });
        const onDeckPointerEnter = () => {
          showDeckControls();
          scheduleDeckControlsHide();
        };
        const onDeckPointerMove = () => {
          showDeckControls();
          scheduleDeckControlsHide();
        };
        const onDeckPointerLeave = () => scheduleDeckControlsHide();
        const onDeckFocusIn = () => showDeckControls();
        const onDeckFocusOut = () => scheduleDeckControlsHide();
        deck.addEventListener('pointerenter', onDeckPointerEnter);
        deck.addEventListener('pointermove', onDeckPointerMove);
        deck.addEventListener('pointerleave', onDeckPointerLeave);
        deck.addEventListener('focusin', onDeckFocusIn);
        deck.addEventListener('focusout', onDeckFocusOut);
        deckHead.addEventListener('pointerenter', showDeckControls);
        deckHead.addEventListener('focusin', showDeckControls);
        deckHead.addEventListener('pointerleave', () => scheduleDeckControlsHide());
        requestAnimationFrame(() => {
          syncControlsHeightVar();
          scheduleDeckControlsHide();
        });
        cleanups.push(() => {
          if (controlsHideTimer) clearTimeout(controlsHideTimer);
          controlsResizeObs?.disconnect();
          controlsResizeObs = null;
          deck.removeEventListener('pointerenter', onDeckPointerEnter);
          deck.removeEventListener('pointermove', onDeckPointerMove);
          deck.removeEventListener('pointerleave', onDeckPointerLeave);
          deck.removeEventListener('focusin', onDeckFocusIn);
          deck.removeEventListener('focusout', onDeckFocusOut);
          deckHead.removeEventListener('pointerenter', showDeckControls);
          deckHead.removeEventListener('focusin', showDeckControls);
        });

        const playlist = document.createElement('div');
        playlist.className = 'video-playlist';
        playlist.setAttribute('aria-label', 'Video list');
        const rowEls = [];
        const rowSubEls = [];
        const rowDurEls = [];
        const subtitleCuesByKey = new Map();
        let subtitleBusy = false;
        let subAbortController = null;
        let forceAsrOnNextRun = false;
        let warmProbeTimer = null;
        const subtitleGlossary = config?.subtitles?.glossary || config?.ui_and_video?.glossary || null;
        cleanups.push(() => {
          subAbortController?.abort();
          subAbortController = null;
          if (warmProbeTimer) {
            clearTimeout(warmProbeTimer);
            warmProbeTimer = null;
          }
        });

        const SHARED_VOL_KEY = 'rdk.pg.audioVol';
        const readSharedVolume = () => {
          try {
            const raw = localStorage.getItem(SHARED_VOL_KEY);
            if (raw === null) return 0.85;
            const n = Number(raw);
            return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0.85;
          } catch { return 0.85; }
        };
        const writeSharedVolume = (val, nextMuted) => {
          try { localStorage.setItem(SHARED_VOL_KEY, String(val)); } catch { /* ignore */ }
          try {
            window.dispatchEvent(new CustomEvent('rdk-pg:volume-change', {
              detail: { volume: val, muted: nextMuted, source: 'video' },
            }));
          } catch { /* ignore */ }
        };
        const formatProgressEta = (done, total, startedAtMs) => {
          if (!startedAtMs || done <= 1 || total <= done) return '';
          const elapsedS = (performance.now() - startedAtMs) / 1000;
          if (elapsedS < 0.8) return '';
          const remS = Math.round((elapsedS / done) * (total - done));
          if (!Number.isFinite(remS) || remS <= 0) return '';
          return remS >= 60 ? ` · ~${Math.floor(remS / 60)}m${String(remS % 60).padStart(2, '0')}s` : ` · ~${remS}s`;
        };

        let activeIdx = 0;
        let loadSeq = 0;
        let playSeq = 0;
        let rafId = null;
        let playing = false;
        let buffering = false;
        let looping = false;
        let muted = false;
        let volume = readSharedVolume();
        let playbackRate = 1;
        let selectedAudioCh = null;
        let selectedExternalAudio = null; // { id, label, track?, decodeBlob? }
        let externalXaTracksCache = null;
        let scrubbing = false;
        let wasPlayingBeforeScrub = false;
        let pipOpen = false;
        let pipWin = null;
        let isFullscreen = false;
        let activeVideo = null;
        let isNativeMode = false;
        let currentIdx = 0;
        let displayedIdx = -1;
        let totalFrames = 1;
        let fps = 15;
        let totalDur = 0;
        let frameCache = new Map();
        let audioEl = null;
        let audioUrl = null;
        let audioBlob = null;
        let audioLoading = null;
        let exporting = false;
        let prefetchRunning = false;
        let priorityTarget = null;
        const isCoarsePointer = typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)')?.matches);
        const MAX_CACHED_FRAMES = isCoarsePointer ? 64 : 128;
        const PREBUFFER_FRAMES = isCoarsePointer ? 8 : 6;
        const LOOKAHEAD_FRAMES = isCoarsePointer ? 16 : 24;
        const STALL_REBUFFER_LAG = 22; // ~1.45s behind at 15 FPS before doing a last-resort rebuffer pause
        const REBUFFER_COOLDOWN_MS = 2500;
        const audioCache = new Map(); // videoKey -> { url, blob, el }
        const videoFrameCaches = new Map(); // videoKey -> Map<frameIdx, { imageData, width, height }>
        const inFlightFrames = new Map(); // `${videoKey}#${frameIdx}` -> Promise<entry|null>
        let canvasCtx = canvasHost.getContext('2d');

        const setBuffering = (next) => {
          const val = Boolean(next);
          if (buffering === val) return;
          buffering = val;
          playBtn.classList.toggle('is-buffering', val);
        };

        const makeImageDataEntry = (rgba, width, height, { takeOwnership = false } = {}) => {
          if (!rgba?.length || !width || !height) return null;
          const owned = takeOwnership && rgba instanceof Uint8ClampedArray && rgba.byteOffset === 0 && rgba.byteLength === rgba.buffer.byteLength
            ? rgba
            : new Uint8ClampedArray(rgba);
          if (typeof ImageData === 'function') {
            return { imageData: new ImageData(owned, width, height), width, height };
          }
          return { rgba: owned, width, height };
        };

        const entryToCanvas = (entry) => {
          if (!entry) return null;
          if (entry.canvas) return entry.canvas;
          if (typeof document === 'undefined') return null;
          const cvs = document.createElement('canvas');
          cvs.width = entry.width;
          cvs.height = entry.height;
          const ctx = cvs.getContext('2d');
          if (ctx) {
            if (entry.imageData) {
              ctx.putImageData(entry.imageData, 0, 0);
            } else if (entry.rgba) {
              const img = ctx.createImageData(entry.width, entry.height);
              img.data.set(entry.rgba);
              ctx.putImageData(img, 0, 0);
            }
          }
          return cvs;
        };

        const setCachedFrame = (cache, idx, entry) => {
          if (!cache || !entry) return;
          if (cache.has(idx)) cache.delete(idx);
          cache.set(idx, entry);
          if (cache.size <= MAX_CACHED_FRAMES) return;
          const keepEnd = Math.min(totalFrames - 1, currentIdx + LOOKAHEAD_FRAMES + 2);
          // First evict frames behind the playhead (oldest first).
          for (const key of cache.keys()) {
            if (key === 0 || key === idx || (key >= currentIdx && key <= keepEnd)) continue;
            if (key < currentIdx) {
              cache.delete(key);
              if (cache.size <= MAX_CACHED_FRAMES) return;
            }
          }
          // Fallback: evict any oldest non-protected entry.
          for (const key of cache.keys()) {
            if (key === 0 || key === idx || key === currentIdx) continue;
            cache.delete(key);
            if (cache.size <= MAX_CACHED_FRAMES) return;
          }
        };

        const getVideoKey = (v, idx = activeIdx) => v.path || v.name || String(idx);

        const decodeFrameData = async (v, idx, videoKey = getVideoKey(v)) => {
          const flightKey = `${videoKey}#${idx}`;
          const existing = inFlightFrames.get(flightKey);
          if (existing) return existing;
          const task = (async () => {
            if (idx === 0 && v.fastProbe && typeof bgSession.decodeVideoFirstFrame === 'function') {
              try {
                const fast = await bgSession.decodeVideoFirstFrame(v);
                if (fast?.rgba?.length && fast.width && fast.height) {
                  const entry = makeImageDataEntry(fast.rgba, fast.width, fast.height);
                  if (entry) {
                    return {
                      entry,
                      frameIndex: 0,
                      frameNo: fast.frameNo ?? 0,
                      totalFrames: fast.totalFrames || v.frameCount || 1,
                      fps: fast.fps || v.fps || 15,
                      isFast: true,
                    };
                  }
                }
              } catch { /* fall through to full probe decode */ }
            }
            if (workerPool?.active && typeof bgSession.readVideoFrameBytes === 'function') {
              try {
                const bs = await bgSession.readVideoFrameBytes(v, idx);
                if (bs?.bytes?.length) {
                  syncVideoMetaFromDecode(v, videos.indexOf(v), bs.totalFrames, bs.fps, false);
                  const dec = await workerPool.decodeMdecBs(bs.bytes, {
                    width: bs.width,
                    height: bs.height,
                    skipCanvas: true,
                  });
                  if (dec?.rgba?.length && dec.width && dec.height) {
                    const entry = makeImageDataEntry(dec.rgba, dec.width, dec.height, { takeOwnership: true });
                    if (entry) {
                      return {
                        entry,
                        frameIndex: bs.frameIndex,
                        frameNo: bs.frameNo,
                        totalFrames: bs.totalFrames,
                        fps: bs.fps,
                      };
                    }
                  }
                }
              } catch { /* fall back to session decoder */ }
            }
            const raw = await bgSession.decodeVideoFrame(v, idx);
            if (raw) syncVideoMetaFromDecode(v, videos.indexOf(v), raw.totalFrames, raw.fps, Boolean(raw.fastProbe));
            if (!raw) return null;
            let entry = null;
            if (raw.rgba?.length && raw.width && raw.height) {
              entry = makeImageDataEntry(raw.rgba, raw.width, raw.height);
            } else if (raw.canvas) {
              const ctx = raw.canvas.getContext('2d');
              const id = ctx?.getImageData(0, 0, raw.canvas.width, raw.canvas.height);
              if (id) entry = { imageData: id, width: raw.canvas.width, height: raw.canvas.height };
              else entry = { canvas: raw.canvas, width: raw.canvas.width, height: raw.canvas.height };
            }
            if (!entry) return null;
            return {
              entry,
              frameIndex: raw.frameIndex,
              frameNo: raw.frameNo,
              totalFrames: raw.totalFrames,
              fps: raw.fps,
            };
          })().finally(() => {
            inFlightFrames.delete(flightKey);
          });
          inFlightFrames.set(flightKey, task);
          return task;
        };

        const describeVideo = (v) => {
          const parts = [];
          if (v.width && v.height) parts.push(`${v.width}×${v.height}`);
          if (v.fps) parts.push(`${v.fps} FPS`);
          if (v.frameCount) parts.push(`${v.frameCount} f`);
          if (v.audioChannels) parts.push(v.audioChannels === 1 ? 'Mono' : 'Stereo');
          if (v.audioSampleRate) parts.push(`${v.audioSampleRate} Hz`);
          return parts.join(' · ') || 'STR';
        };

        let lastCurTimeText = '';
        let lastDurTimeText = '';
        let lastCounterText = '';
        let lastScrubPct = '';
        let lastScrubVal = '';
        let lastPlayHref = '#i-play';
        let lastMuteHref = '#i-volume';
        let lastFullscreenHref = '#i-maximize';
        let lastVolPct = '';

        const setPlayIcon = (href) => {
          if (lastPlayHref === href) return;
          lastPlayHref = href;
          playUseEl?.setAttribute('href', href);
        };

        const setScrubValue = (idx) => {
          const next = String(idx);
          if (lastScrubVal === next) return;
          lastScrubVal = next;
          scrub.value = next;
        };

        const SUB_STYLE_KEY = 'rdk.pg.subtitleStyle';
        const SUB_FONT_KEY = 'rdk.pg.subtitleFont';
        const SUB_OFFSET_KEY = 'rdk.pg.subtitleOffsetMs';
        const SUB_TAIL_KEY = 'rdk.pg.subtitleTailMs';
        const SUB_OVERLAP_KEY = 'rdk.pg.subtitleOverlapMode';
        const SUB_AUDIO_PRESET_KEY = 'rdk.pg.subtitleAudioPreset';
        const SUB_CONTEXT_TAGS_KEY = 'rdk.pg.subtitleContextTags';
        const SUB_CONTEXT_MODE_KEY = 'rdk.pg.subtitleContextMode';
        let subtitleStyle = (() => {
          try { return localStorage.getItem(SUB_STYLE_KEY) || 'classic'; } catch { return 'classic'; }
        })();
        let subtitleFont = (() => {
          try { return localStorage.getItem(SUB_FONT_KEY) || 'sans'; } catch { return 'sans'; }
        })();
        let subtitleOffsetMs = (() => {
          try {
            const raw = localStorage.getItem(SUB_OFFSET_KEY);
            const n = raw !== null ? Number(raw) : -350;
            return Number.isFinite(n) ? n : -350;
          } catch { return -350; }
        })();
        let subtitleTailMs = (() => {
          try {
            const raw = localStorage.getItem(SUB_TAIL_KEY);
            const n = raw !== null ? Number(raw) : 250;
            return Number.isFinite(n) ? Math.max(0, n) : 250;
          } catch { return 250; }
        })();
        let subtitleOverlapMode = (() => {
          try {
            const raw = localStorage.getItem(SUB_OVERLAP_KEY);
            return raw === 'carousel' ? 'carousel' : 'queue';
          } catch { return 'queue'; }
        })();
        let subtitleAudioPreset = (() => {
          try {
            const raw = localStorage.getItem(SUB_AUDIO_PRESET_KEY);
            return (raw === 'norm16k' || raw === 'bandpass16k') ? raw : 'raw16k';
          } catch { return 'raw16k'; }
        })();
        let subtitleContextTags = (() => {
          try {
            return localStorage.getItem(SUB_CONTEXT_TAGS_KEY) !== 'off';
          } catch { return true; }
        })();
        let subtitleContextMode = (() => {
          try {
            const raw = localStorage.getItem(SUB_CONTEXT_MODE_KEY);
            return (raw === 'yamnet' || raw === 'diarize' || raw === 'both') ? raw : 'none';
          } catch { return 'none'; }
        })();
        const formatCueMetaLabel = (cue) => {
          if (!subtitleContextTags || !cue || typeof cue !== 'object') return '';
          const actor = String(cue.speaker || cue.actor || cue.subject || '').trim();
          const tag = Array.isArray(cue.tags) && cue.tags.length ? `#${cue.tags[0]}` : '';
          return [actor, tag].filter(Boolean).join(' · ');
        };
        const applySubtitleOverlayClasses = () => {
          subtitleOverlay.classList.remove(
            'sub-style-classic', 'sub-style-typewriter', 'sub-style-typespan', 'sub-style-teleprompter',
            'sub-font-sans', 'sub-font-serif', 'sub-font-mono'
          );
          subtitleOverlay.classList.add(`sub-style-${subtitleStyle}`, `sub-font-${subtitleFont}`);
          const activeLang = subModeSelect.value === 'en' ? 'en' : subTargetLang;
          subtitleOverlay.dir = isRtlLanguage(activeLang) ? 'rtl' : 'ltr';
        };
        applySubtitleOverlayClasses();
        const formatCueDisplay = (cue, mode) => {
          const trEntry = cue?.translations?.[`${subTargetLang}:${selectedSubEngine}`]
            || cue?.translations?.[subTargetLang];
          const trText = typeof trEntry === 'string' ? trEntry : (trEntry?.text || '');
          const enText = cue?.text || '';
          if (mode === 'en') return enText;
          if (mode === 'both') return trText ? `${enText}\n${trText}` : enText;
          return trText || enText;
        };
        const emitCachedTranscript = (v, vKey, cues) => {
          if (typeof window === 'undefined' || !v || !Array.isArray(cues) || !cues.length) return;
          window.dispatchEvent(new CustomEvent('rdk-pg:video-transcripts-updated', {
            detail: {
              key: vKey,
              title: v.name || v.path || vKey,
              videoRef: v.path || v.name || vKey,
              projectTitle: config?.name || config?.title || 'RDK.PG Video',
              cues,
              engineId: selectedSubEngine,
              asrModelId: selectedSubAsr,
              targetLang: subTargetLang,
            },
          }));
        };
        const onSubtitleStyleChange = (ev) => {
          const d = ev?.detail || {};
          if (d.style) subtitleStyle = d.style;
          if (d.font) subtitleFont = d.font;
          if (d.offsetMs !== undefined && Number.isFinite(Number(d.offsetMs))) {
            subtitleOffsetMs = Number(d.offsetMs);
          }
          if (d.tailMs !== undefined && Number.isFinite(Number(d.tailMs))) {
            subtitleTailMs = Math.max(0, Number(d.tailMs));
          }
          if (d.overlapMode === 'queue' || d.overlapMode === 'carousel') {
            subtitleOverlapMode = d.overlapMode;
          }
          if (d.audioPreset && (d.audioPreset === 'raw16k' || d.audioPreset === 'norm16k' || d.audioPreset === 'bandpass16k')) {
            if (d.audioPreset !== subtitleAudioPreset) {
              subtitleAudioPreset = d.audioPreset;
              forceAsrOnNextRun = true;
            }
          }
          if (d.contextTags !== undefined) {
            subtitleContextTags = d.contextTags !== 'off' && Boolean(d.contextTags);
          }
          if (d.contextMode && (d.contextMode === 'none' || d.contextMode === 'yamnet' || d.contextMode === 'diarize' || d.contextMode === 'both')) {
            if (d.contextMode !== subtitleContextMode) {
              subtitleContextMode = d.contextMode;
              forceAsrOnNextRun = true;
            }
          }
          applySubtitleOverlayClasses();
          updateReadout(currentIdx);
        };
        window.addEventListener('rdk-pg:subtitle-style-change', onSubtitleStyleChange);
        cleanups.push(() => window.removeEventListener('rdk-pg:subtitle-style-change', onSubtitleStyleChange));

        let tpViewportEl = null;
        let tpTrackEl = null;
        let tpDockEl = null;
        let tpDockFillEl = null;
        let tpDockTimeEl = null;
        let tpDockLabelEl = null;
        let tpLineEls = [];
        let tpBarFillEls = [];
        let tpSignature = '';
        let tpLastIdx = -999;
        let tpLastFocusIdx = -1;
        let tpLastPctKey = '';
        let tpRafId = 0;

        const clearTpTrack = () => {
          if (tpRafId) {
            cancelAnimationFrame(tpRafId);
            tpRafId = 0;
          }
          tpViewportEl = null;
          tpTrackEl = null;
          tpDockEl = null;
          tpDockFillEl = null;
          tpDockTimeEl = null;
          tpDockLabelEl = null;
          tpLineEls = [];
          tpBarFillEls = [];
          tpSignature = '';
          tpLastIdx = -999;
          tpLastFocusIdx = -1;
          tpLastPctKey = '';
        };

        const syncTpScrollPosition = (focusIdx) => {
          if (!tpTrackEl || !tpViewportEl || !tpLineEls.length) return;
          const safeIdx = Math.max(0, Math.min(tpLineEls.length - 1, focusIdx));
          const targetEl = tpLineEls[safeIdx];
          if (!targetEl) return;
          const viewH = tpViewportEl.clientHeight || 0;
          const lineTop = targetEl.offsetTop || 0;
          const lineH = targetEl.offsetHeight || 22;
          const shiftY = viewH > 0
            ? Math.max(0, Math.round(lineTop - (viewH - lineH) / 2))
            : Math.max(0, (safeIdx - 1) * lineH);
          tpTrackEl.style.transform = `translate3d(0, -${shiftY}px, 0)`;
        };

        const appendTypeSpanLine = (parent, text, entry, nowMs, { useWordTimings = false, className = '' } = {}) => {
          const lineEl = document.createElement('span');
          lineEl.className = className ? `sub-typespan-line ${className}` : 'sub-typespan-line';
          const resTs = computeTypeSpanTokens(text, entry, nowMs, { useWordTimings });
          resTs.tokens.forEach((tok, idx) => {
            if (idx > 0) lineEl.appendChild(document.createTextNode(' '));
            const wEl = document.createElement('span');
            wEl.className = `sub-typespan-word is-${tok.state}`;
            wEl.textContent = tok.text;
            lineEl.appendChild(wEl);
          });
          parent.appendChild(lineEl);
          return resTs.done;
        };

        const renderTypewriterLine = (parent, text, entry, nowMs, { useWordTimings = false, className = '' } = {}) => {
          const lineEl = document.createElement('span');
          lineEl.className = className ? `sub-type-line ${className}` : 'sub-type-line';
          const tw = computeTypewriterVisibleText(text, entry, nowMs, { useWordTimings });
          lineEl.textContent = tw.text;
          if (!tw.done) lineEl.classList.add('is-typing');
          parent.appendChild(lineEl);
          return tw.done;
        };

        const updateReadout = (idx) => {
          const nextCur = fmtTime(idx / fps);
          if (lastCurTimeText !== nextCur) {
            lastCurTimeText = nextCur;
            curTimeLabel.textContent = nextCur;
          }
          const nextDur = fmtTime(totalDur);
          if (lastDurTimeText !== nextDur) {
            lastDurTimeText = nextDur;
            durTimeLabel.textContent = nextDur;
          }
          const nextCounter = `${idx + 1}/${totalFrames}`;
          if (lastCounterText !== nextCounter) {
            lastCounterText = nextCounter;
            frameCounterLabel.textContent = nextCounter;
          }
          const pct = totalFrames > 1 ? Math.max(0, Math.min(100, (idx / (totalFrames - 1)) * 100)) : 0;
          const pctStr = `${pct.toFixed(2)}%`;
          if (lastScrubPct !== pctStr) {
            lastScrubPct = pctStr;
            scrub.style.setProperty('--seek-progress', pctStr);
          }
          if (videoTextEnabled && activeVideo) {
            const vKey = getVideoKey(activeVideo, activeIdx);
            const cues = subtitleCuesByKey.get(vKey);
            const nowMs = (idx / fps) * 1000;
            if (cues?.length) {
              const mode = subModeSelect.value || 'es';
              const timingOpts = {
                leadMs: subtitleOffsetMs,
                tailMs: subtitleTailMs,
                overlapMode: subtitleOverlapMode,
              };
              const res = findActiveCuesWithTiming(cues, nowMs, timingOpts);
              const activeSet = new Set(res.activeCues.map((a) => a.index));
              if (subtitleStyle === 'teleprompter') {
                const lines = cues.map((c) => formatCueDisplay(c, mode));
                const metaSig = cues.map((c) => formatCueMetaLabel(c)).join('\u0002');
                const sig = `${vKey}|${mode}|${subTargetLang}|${selectedSubEngine}|${lines.join('\u0001')}|${metaSig}`;
                const focusIdx = res.primary
                  ? res.primary.index
                  : (res.nextIndex >= 0 ? res.nextIndex : Math.max(0, res.prevIndex));
                if (!tpTrackEl || !tpViewportEl || !tpDockEl || tpSignature !== sig || tpViewportEl.parentElement !== subtitleOverlay) {
                  subtitleOverlay.textContent = '';
                  tpViewportEl = document.createElement('div');
                  tpViewportEl.className = 'sub-tp-viewport';
                  tpTrackEl = document.createElement('div');
                  tpTrackEl.className = 'sub-tp-track';
                  tpBarFillEls = [];
                  tpLineEls = lines.map((txt, cIdx) => {
                    const sp = document.createElement('span');
                    sp.className = 'sub-tp-line';
                    const metaLabel = formatCueMetaLabel(cues[cIdx]);
                    if (metaLabel) {
                      const badge = document.createElement('span');
                      badge.className = 'sub-meta-badge';
                      badge.textContent = metaLabel;
                      sp.appendChild(badge);
                    }
                    sp.appendChild(document.createTextNode(txt || ' '));
                    const bar = document.createElement('span');
                    bar.className = 'sub-tp-bar';
                    const fill = document.createElement('span');
                    fill.className = 'sub-tp-bar-fill';
                    bar.appendChild(fill);
                    sp.appendChild(bar);
                    tpBarFillEls.push(fill);
                    tpTrackEl.appendChild(sp);
                    return sp;
                  });
                  tpViewportEl.appendChild(tpTrackEl);
                  // Persistent bottom cooldown dock sits outside the scrolling viewport so line wrapping
                  // or live streaming cue rebuilds can never clip or hide the countdown bar.
                  tpDockEl = document.createElement('div');
                  tpDockEl.className = 'sub-tp-dock';
                  const dockBar = document.createElement('span');
                  dockBar.className = 'sub-tp-dock-bar';
                  tpDockFillEl = document.createElement('span');
                  tpDockFillEl.className = 'sub-tp-dock-fill';
                  dockBar.appendChild(tpDockFillEl);
                  tpDockLabelEl = document.createElement('span');
                  tpDockLabelEl.className = 'sub-tp-dock-label';
                  tpDockTimeEl = document.createElement('span');
                  tpDockTimeEl.className = 'sub-tp-dock-time';
                  tpDockEl.append(tpDockLabelEl, dockBar, tpDockTimeEl);
                  subtitleOverlay.append(tpViewportEl, tpDockEl);
                  tpSignature = sig;
                  tpLastIdx = -999;
                  tpLastPctKey = '';
                }
                const stateKey = `${res.inGap ? 'g' : 'a'}:${[...activeSet].join(',')}:${focusIdx}`;
                if (tpLastIdx !== stateKey || tpLastFocusIdx !== focusIdx) {
                  tpLastIdx = stateKey;
                  tpLastFocusIdx = focusIdx;
                  tpLineEls.forEach((sp, i) => {
                    const isActive = activeSet.has(i);
                    const isNextUp = res.inGap && res.nextIndex === i;
                    const isPast = !isActive && (!res.inGap
                      ? (res.primary ? i < res.primary.index : false)
                      : (res.prevIndex >= 0 && i <= res.prevIndex));
                    sp.classList.toggle('is-active', Boolean(isActive));
                    sp.classList.toggle('is-next-up', Boolean(isNextUp));
                    sp.classList.toggle('is-past', Boolean(isPast));
                    sp.classList.toggle('is-future', !isActive && !isPast && !isNextUp);
                    if (!isNextUp && sp.hasAttribute('data-tp-countdown')) {
                      sp.removeAttribute('data-tp-countdown');
                    }
                  });
                  syncTpScrollPosition(focusIdx);
                  if (tpRafId) cancelAnimationFrame(tpRafId);
                  tpRafId = requestAnimationFrame(() => {
                    tpRafId = 0;
                    syncTpScrollPosition(tpLastFocusIdx);
                  });
                }
                // Shrinking countdown bar on active cue (remaining time) or next-up cue (time until start).
                let barIdx = -1;
                let barRatio = 0;
                let countdownLabel = '';
                let dockTag = 'IDLE';
                if (!res.inGap && res.primary) {
                  barIdx = res.primary.index;
                  const span = Math.max(100, res.primary.endMs - res.primary.startMs);
                  const remMs = Math.max(0, res.primary.endMs - nowMs);
                  barRatio = Math.max(0, Math.min(1, remMs / span));
                  countdownLabel = `${(remMs / 1000).toFixed(1)}s`;
                  dockTag = `${barIdx + 1}/${cues.length}`;
                } else if (res.inGap && res.nextIndex >= 0) {
                  barIdx = res.nextIndex;
                  const nextWin = computeEffectiveCueWindow(cues, res.nextIndex, timingOpts);
                  const prevEnd = res.prevIndex >= 0
                    ? computeEffectiveCueWindow(cues, res.prevIndex, timingOpts).endMs
                    : 0;
                  const gapSpan = Math.max(100, nextWin.startMs - prevEnd);
                  const remMs = Math.max(0, nextWin.startMs - nowMs);
                  barRatio = Math.max(0, Math.min(1, remMs / gapSpan));
                  countdownLabel = `${(remMs / 1000).toFixed(1)}s`;
                  dockTag = `NEXT ${res.nextIndex + 1}/${cues.length}`;
                }
                const pctKey = `${res.inGap ? 'g' : 'a'}:${barIdx}:${Math.round(barRatio * 100)}:${countdownLabel}:${dockTag}`;
                if (pctKey !== tpLastPctKey) {
                  tpLastPctKey = pctKey;
                  tpBarFillEls.forEach((fill, i) => {
                    fill.style.transform = i === barIdx ? `scaleX(${barRatio.toFixed(3)})` : 'scaleX(0)';
                  });
                  if (tpDockEl && tpDockFillEl && tpDockTimeEl && tpDockLabelEl) {
                    tpDockEl.classList.toggle('is-next-up', Boolean(res.inGap && res.nextIndex >= 0));
                    tpDockEl.classList.toggle('is-active', Boolean(!res.inGap && res.primary));
                    tpDockFillEl.style.transform = `scaleX(${barRatio.toFixed(3)})`;
                    tpDockTimeEl.textContent = countdownLabel || '—';
                    tpDockLabelEl.textContent = dockTag;
                  }
                  if (barIdx >= 0 && res.inGap && countdownLabel && tpLineEls[barIdx]) {
                    tpLineEls[barIdx].setAttribute('data-tp-countdown', countdownLabel);
                  }
                }
                subtitleOverlay.classList.remove('is-typing');
                subtitleOverlay.hidden = false;
              } else {
                if (tpTrackEl) clearTpTrack();
                if (!res.inGap && res.activeCues.length) {
                  subtitleOverlay.textContent = '';
                  subtitleOverlay.classList.toggle('is-bilingual', mode === 'both');
                  let anyTyping = false;
                  const stack = res.activeCues.length > 1 ? document.createElement('div') : null;
                  if (stack) stack.className = 'sub-cue-stack';
                  for (const entry of res.activeCues) {
                    const enText = entry.cue?.text || '';
                    const trEntry = entry.cue?.translations?.[`${subTargetLang}:${selectedSubEngine}`]
                      || entry.cue?.translations?.[subTargetLang];
                    const trText = typeof trEntry === 'string' ? trEntry : (trEntry?.text || '');
                    const fullLine = formatCueDisplay(entry.cue, mode);
                    if (!fullLine) continue;
                    const row = stack ? document.createElement('span') : subtitleOverlay;
                    if (stack) row.className = 'sub-cue-entry';
                    const metaLabel = formatCueMetaLabel(entry.cue);
                    if (metaLabel) {
                      const badge = document.createElement('span');
                      badge.className = 'sub-meta-badge';
                      badge.textContent = metaLabel;
                      row.appendChild(badge);
                    }
                    if (subtitleStyle === 'typespan') {
                      if (mode === 'both' && enText && trText) {
                        const d1 = appendTypeSpanLine(row, enText, entry, nowMs, { useWordTimings: true, className: 'is-source' });
                        const d2 = appendTypeSpanLine(row, trText, entry, nowMs, { useWordTimings: false, className: 'is-target' });
                        if (!d1 || !d2) anyTyping = true;
                      } else {
                        const d1 = appendTypeSpanLine(row, fullLine, entry, nowMs, { useWordTimings: mode === 'en' });
                        if (!d1) anyTyping = true;
                      }
                    } else if (subtitleStyle === 'typewriter') {
                      if (mode === 'both' && enText && trText) {
                        // Both lines use synchronized character cadence so EN never jumps ahead of ES.
                        const d1 = renderTypewriterLine(row, enText, entry, nowMs, { useWordTimings: false, className: 'is-source' });
                        const d2 = renderTypewriterLine(row, trText, entry, nowMs, { useWordTimings: false, className: 'is-target' });
                        if (!d1 || !d2) anyTyping = true;
                      } else {
                        const d1 = renderTypewriterLine(row, fullLine, entry, nowMs, { useWordTimings: false });
                        if (!d1) anyTyping = true;
                      }
                    } else {
                      row.appendChild(document.createTextNode(fullLine));
                    }
                    if (stack && subtitleStyle === 'typewriter' && anyTyping) row.classList.add('is-typing-row');
                    if (stack) stack.appendChild(row);
                  }
                  if (stack) subtitleOverlay.appendChild(stack);
                  subtitleOverlay.classList.remove('is-typing');
                  subtitleOverlay.hidden = !subtitleOverlay.textContent;
                } else {
                  subtitleOverlay.classList.remove('is-typing', 'is-bilingual');
                  subtitleOverlay.hidden = true;
                }
              }
            } else {
              if (tpTrackEl) clearTpTrack();
              subtitleOverlay.hidden = true;
            }
          } else {
            if (tpTrackEl) clearTpTrack();
            subtitleOverlay.hidden = true;
          }
        };

        const emitVideoSelection = (v) => {
          if (typeof onSelectMedia !== 'function' || !v) return;
          const res = (v.width && v.height) ? `${v.width}×${v.height}` : '—';
          const fpsLabel = v.fps ? `${v.fps}` : '—';
          const framesLabel = v.frameCount ? String(v.frameCount) : '—';
          const durLabel = v.durationS ? `${v.durationS}s` : (v.frameCount && v.fps ? `${(v.frameCount / v.fps).toFixed(2)}s` : '—');
          const audioLabel = (v.audioSectors || 0) > 0
            ? `${v.stereo ? 'Stereo' : 'Mono'}${v.sampleRate ? ` · ${v.sampleRate} Hz` : ''}`
            : 'None';
          const sizeLabel = v.size ? `${(v.size / (1024 * 1024)).toFixed(2)} MB` : '—';
          onSelectMedia([
            ['Type', 'FMV Video (.STR)'],
            ['Name', v.name || v.path || 'video.str'],
            ['Resolution', res],
            ['FPS', fpsLabel],
            ['Frames', framesLabel],
            ['Duration', durLabel],
            ['Audio', audioLabel],
            ['Size', sizeLabel],
          ]);
        };

        const syncVideoMetaFromDecode = (v, vIdx, nextTotal, nextFps, isFast = false) => {
          if (!v || isFast) return;
          const tf = Number(nextTotal || 0);
          const nf = Number(nextFps || 0);
          let changed = false;
          if (tf > 0 && tf !== Number(v.frameCount || 0)) {
            v.frameCount = tf;
            changed = true;
          }
          if (nf > 0 && nf !== Number(v.fps || 0)) {
            v.fps = nf;
            changed = true;
          }
          if (v.fastProbe) {
            v.fastProbe = false;
            changed = true;
          }
          if (changed && v.frameCount && v.fps) {
            v.durationS = +(v.frameCount / v.fps).toFixed(2);
            if (rowSubEls[vIdx]) rowSubEls[vIdx].textContent = describeVideo(v);
            if (rowDurEls[vIdx]) rowDurEls[vIdx].textContent = v.durationS ? `${v.durationS}s` : `${v.frameCount}f`;
          }
          if (v === activeVideo && changed) {
            fps = Number(v.fps || fps || 15);
            totalFrames = Number(v.frameCount || totalFrames || 1);
            totalDur = v.durationS || totalFrames / fps;
            scrub.max = String(Math.max(0, totalFrames - 1));
            deckMeta.textContent = describeVideo(v);
            if (currentIdx >= totalFrames) {
              currentIdx = Math.max(0, totalFrames - 1);
              setScrubValue(currentIdx);
            }
            lastDurTimeText = '';
            lastCounterText = '';
            updateReadout(currentIdx);
            emitVideoSelection(v);
          }
        };

        const drawFrameEntry = (entry, idx, { skipHud = false } = {}) => {
          if (!entry) return;
          displayedIdx = idx;
          if (!skipHud) {
            currentIdx = idx;
            setScrubValue(idx);
            updateReadout(idx);
          }
          const ctx = canvasCtx || (canvasCtx = canvasHost.getContext('2d'));
          if (!ctx) return;
          if (canvasHost.width !== entry.width || canvasHost.height !== entry.height) {
            canvasHost.width = entry.width;
            canvasHost.height = entry.height;
          }
          if (entry.imageData) {
            ctx.putImageData(entry.imageData, 0, 0);
          } else if (entry.canvas) {
            ctx.drawImage(entry.canvas, 0, 0);
          } else if (entry.rgba) {
            const img = ctx.createImageData(entry.width, entry.height);
            img.data.set(entry.rgba);
            ctx.putImageData(img, 0, 0);
          }
        };

        const stopPlayback = () => {
          playSeq += 1;
          playing = false;
          setBuffering(false);
          priorityTarget = null;
          if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
          }
          if (audioEl) audioEl.pause();
          if (!nativeVideoEl.hidden) nativeVideoEl.pause();
          setPlayIcon('#i-play');
        };

        const restoreDeckFromPip = () => {
          deck.classList.remove('is-pip');
          if (deckPlaceholder.parentElement) deckPlaceholder.after(deck);
          deckPlaceholder.hidden = true;
          pipOpen = false;
          pipBtn.classList.remove('active');
          pipBtn.setAttribute('aria-pressed', 'false');
        };

        const setPipState = async (open) => {
          const next = Boolean(open);
          if (pipOpen === next) return;
          if (!next) {
            if (pipWin) {
              const w = pipWin;
              pipWin = null;
              try { w.close(); } catch { /* ignore */ }
            }
            restoreDeckFromPip();
            return;
          }
          if (isFullscreen || document.fullscreenElement === fsTarget) {
            await setFullscreenState(false);
          }
          pipOpen = true;
          pipBtn.classList.add('active');
          pipBtn.setAttribute('aria-pressed', 'true');
          deckPlaceholder.style.height = `${Math.max(120, Math.round(deck.getBoundingClientRect().height))}px`;
          deckPlaceholder.hidden = false;

          // Prefer native Document Picture-in-Picture on supporting desktop Chromium browsers.
          if (typeof window !== 'undefined' && window.documentPictureInPicture?.requestWindow && !isCoarsePointer) {
            try {
              const w = await window.documentPictureInPicture.requestWindow({
                width: 420,
                height: Math.max(280, Math.round(deck.getBoundingClientRect().height)),
              });
              pipWin = w;
              for (const styleEl of document.querySelectorAll('link[rel="stylesheet"], style')) {
                try { w.document.head.appendChild(styleEl.cloneNode(true)); } catch { /* ignore */ }
              }
              w.document.documentElement.dataset.theme = document.documentElement.dataset.theme || 'dark';
              w.document.documentElement.dataset.palette = document.documentElement.dataset.palette || '';
              w.document.body.style.margin = '0';
              w.document.body.style.background = 'var(--bg-app, #09090b)';
              w.document.body.appendChild(deck);
              deck.classList.add('is-doc-pip');
              w.addEventListener('pagehide', () => {
                if (pipWin === w) {
                  pipWin = null;
                  deck.classList.remove('is-doc-pip');
                  restoreDeckFromPip();
                }
              }, { once: true });
              return;
            } catch {
              pipWin = null;
            }
          }
          // Graceful floating inline PiP fallback (mobile & non-Document-PiP browsers).
          deck.classList.add('is-pip');
          document.body.appendChild(deck);
        };

        const syncFullscreenIcon = () => {
          const active = isFullscreen || document.fullscreenElement === fsTarget;
          fullscreenBtn.classList.toggle('active', active);
          fullscreenBtn.setAttribute('aria-pressed', String(active));
          const lbl = active ? t('video.exitFullscreen') : t('video.fullscreen');
          fullscreenBtn.title = lbl;
          fullscreenBtn.setAttribute('aria-label', lbl);
          const nextHref = active ? '#i-minimize' : '#i-maximize';
          if (lastFullscreenHref !== nextHref) {
            lastFullscreenHref = nextHref;
            fullscreenUseEl?.setAttribute('href', nextHref);
          }
        };

        const getLeftVideoSidebar = () => document.getElementById('left-video-sidebar');

        const rescueLeftVideoSidebar = () => {
          const leftVideoSidebar = getLeftVideoSidebar();
          if (!leftVideoSidebar) return;
          if (leftVideoSidebar.parentElement === mediaStage) {
            const leftVideoAnchorPrev = document.getElementById('left-audio-sidebar') || document.getElementById('left-hierarchy');
            const leftPaneEl = document.getElementById('pane-left');
            if (leftVideoAnchorPrev?.parentElement) {
              leftVideoAnchorPrev.after(leftVideoSidebar);
            } else if (leftPaneEl) {
              leftPaneEl.appendChild(leftVideoSidebar);
            }
            leftVideoSidebar.hidden = !document.getElementById('view-video')?.classList.contains('active');
          }
        };

        const restoreDeckFromFullscreen = () => {
          deck.classList.remove('is-fullscreen');
          fsTarget.classList.remove('is-fullscreen-layout', 'playlist-hidden');
          rescueLeftVideoSidebar();
          if (!getLeftVideoSidebar() && playlist.parentElement !== strList && strList.isConnected) {
            strList.appendChild(playlist);
          }
          if (mediaStage && deck.parentElement !== mediaStage && !pipOpen) {
            mediaStage.insertBefore(deck, deckPlaceholder.parentElement === mediaStage ? deckPlaceholder : null);
          } else if (!mediaStage && deck.parentElement === strList && deckPlaceholder.parentElement) {
            deckPlaceholder.after(deck);
          }
          requestAnimationFrame(() => {
            syncControlsHeightVar();
            applySubtitleOffset();
          });
        };

        const mountSidebarIntoFullscreenStage = () => {
          if (!mediaStage) return;
          if (deck.parentElement !== mediaStage) {
            mediaStage.insertBefore(deck, mediaStage.firstChild);
          }
          const leftVideoSidebar = getLeftVideoSidebar();
          if (leftVideoSidebar) {
            leftVideoSidebar.hidden = false;
            leftVideoSidebar.removeAttribute('hidden');
            if (leftVideoSidebar.parentElement !== mediaStage) {
              mediaStage.appendChild(leftVideoSidebar);
            }
          } else if (playlist.parentElement !== mediaStage) {
            mediaStage.appendChild(playlist);
          }
        };

        const applyFullscreenActiveClasses = () => {
          isFullscreen = true;
          mountSidebarIntoFullscreenStage();
          deck.classList.add('is-fullscreen');
          fsTarget.classList.add('is-fullscreen-layout');
          fsTarget.classList.toggle('playlist-hidden', !playlistVisibleInFullscreen);
          syncListToggleBtn(playlistVisibleInFullscreen);
          syncFullscreenIcon();
          requestAnimationFrame(() => {
            syncControlsHeightVar();
            applySubtitleOffset();
          });
        };

        const setFullscreenState = async (open) => {
          const next = Boolean(open);
          if (next) {
            if (pipOpen) await setPipState(false);
            if (!mediaStage && deck.parentElement !== strList) {
              strList.insertBefore(deck, strList.firstChild);
            }
            applyFullscreenActiveClasses();
            if (fsTarget.requestFullscreen && document.fullscreenElement !== fsTarget) {
              try {
                await fsTarget.requestFullscreen();
                if (document.fullscreenElement === fsTarget || isFullscreen) {
                  applyFullscreenActiveClasses();
                }
              } catch {
                // Keep CSS fullscreen fallback active cleanly when native requestFullscreen is blocked.
              }
            }
          } else {
            isFullscreen = false;
            restoreDeckFromFullscreen();
            syncListToggleBtn(leftPaneOpenState);
            syncFullscreenIcon();
            if (document.fullscreenElement === fsTarget && document.exitFullscreen) {
              try { await document.exitFullscreen(); } catch { /* ignore */ }
            }
          }
        };

        const onFsChange = () => {
          const nativeFs = document.fullscreenElement === fsTarget;
          if (nativeFs) {
            applyFullscreenActiveClasses();
          } else if (isFullscreen && fsTarget.requestFullscreen) {
            isFullscreen = false;
            restoreDeckFromFullscreen();
            syncListToggleBtn(leftPaneOpenState);
          }
          syncFullscreenIcon();
        };
        document.addEventListener('fullscreenchange', onFsChange);

        const onSharedVolumeChange = (ev) => {
          const detail = ev?.detail;
          if (!detail || detail.source === 'video') return;
          if (Number.isFinite(detail.volume)) volume = Math.max(0, Math.min(1, detail.volume));
          if (typeof detail.muted === 'boolean') muted = detail.muted;
          if (audioEl) applyAudioPrefs(audioEl);
          syncVolumeUi();
        };
        window.addEventListener('rdk-pg:volume-change', onSharedVolumeChange);

        cleanups.push(() => {
          loadSeq += 1;
          stopPlayback();
          document.removeEventListener('fullscreenchange', onFsChange);
          window.removeEventListener('rdk-pg:volume-change', onSharedVolumeChange);
          isFullscreen = false;
          restoreDeckFromFullscreen();
          fsTarget.classList.remove('playlist-hidden', 'is-fullscreen-layout');
          if (document.fullscreenElement === fsTarget && document.exitFullscreen) {
            document.exitFullscreen().catch(() => {});
          }
          if (pipOpen) void setPipState(false);
          inFlightFrames.clear();
          if (deck.parentElement === document.body) deck.remove();
        });

        const showFrame = async (idx, expectedSeq = loadSeq, expectedPlaySeq = null) => {
          if (!activeVideo || isNativeMode) return;
          if (expectedSeq !== loadSeq) return;
          if (expectedPlaySeq !== null && expectedPlaySeq !== playSeq) return;
          const clamped = Math.max(0, Math.min(totalFrames - 1, idx | 0));
          const cached = frameCache.get(clamped);
          if (cached) {
            drawFrameEntry(cached, clamped);
            return;
          }
          // Update scrubber/readout optimistically while preserving the last painted canvas frame (never blank black).
          setScrubValue(clamped);
          updateReadout(clamped);
          const vKey = getVideoKey(activeVideo, activeIdx);
          const next = await decodeFrameData(activeVideo, clamped, vKey);
          if (expectedSeq !== loadSeq) return;
          if (expectedPlaySeq !== null && expectedPlaySeq !== playSeq) return;
          if (next?.entry) {
            setCachedFrame(frameCache, clamped, next.entry);
            drawFrameEntry(next.entry, clamped);
          }
        };

        const pumpPrefetch = async (lSeq, pSeq) => {
          if (prefetchRunning) return;
          prefetchRunning = true;
          try {
            while (playing && lSeq === loadSeq && pSeq === playSeq && activeVideo && !isNativeMode) {
              let nextIdx = -1;
              if (priorityTarget !== null) {
                const pt = Math.max(0, Math.min(totalFrames - 1, priorityTarget | 0));
                priorityTarget = null;
                if (!frameCache.has(pt)) nextIdx = pt;
              }
              if (nextIdx < 0) {
                const maxLook = Math.min(totalFrames - 1, currentIdx + LOOKAHEAD_FRAMES);
                for (let i = currentIdx; i <= maxLook; i++) {
                  if (!frameCache.has(i)) {
                    nextIdx = i;
                    break;
                  }
                }
              }
              if (nextIdx < 0) break;
              const vKey = getVideoKey(activeVideo, activeIdx);
              const dec = await decodeFrameData(activeVideo, nextIdx, vKey);
              if (!playing || lSeq !== loadSeq || pSeq !== playSeq) break;
              if (dec?.entry) {
                setCachedFrame(frameCache, nextIdx, dec.entry);
                // Paint immediately if this frame catches up to or matches the live playhead.
                if (nextIdx > displayedIdx && nextIdx <= currentIdx) {
                  drawFrameEntry(dec.entry, nextIdx);
                }
              }
            }
          } finally {
            prefetchRunning = false;
          }
        };

        const getAudioCacheKey = (v, idx = activeIdx) => {
          const base = getVideoKey(v, idx);
          if (selectedExternalAudio) return `${base}#ext:${selectedExternalAudio.id}`;
          return selectedAudioCh !== null ? `${base}#ch${selectedAudioCh}` : base;
        };

        const applyAudioPrefs = (el) => {
          if (!el) return;
          el.muted = muted;
          el.volume = Math.max(0, Math.min(1, volume));
          el.playbackRate = playbackRate;
        };

        const loadExternalXaTracks = async () => {
          if (externalXaTracksCache !== null) return externalXaTracksCache;
          if (typeof bgSession?.scanXaTracks !== 'function') {
            externalXaTracksCache = [];
            return externalXaTracksCache;
          }
          try {
            const list = (await bgSession.scanXaTracks()) || [];
            externalXaTracksCache = Array.isArray(list) ? list : [];
          } catch {
            externalXaTracksCache = [];
          }
          return externalXaTracksCache;
        };

        const hasActiveAudioSource = (v = activeVideo) => Boolean(
          v && (
            selectedExternalAudio
            || (canAudio && (v.audioSectors || 0) > 0)
          )
        );

        const disposeStreamAudio = () => {
          if (audioEl && typeof audioEl.dispose === 'function') {
            audioEl.dispose();
          }
        };

        const ensureAudio = async ({ requireBlob = false } = {}) => {
          if (!hasActiveAudioSource(activeVideo)) return null;
          const key = getAudioCacheKey(activeVideo, activeIdx);
          const cached = audioCache.get(key);
          if (cached) {
            if (audioEl !== cached.el) disposeStreamAudio();
            audioEl = cached.el;
            audioUrl = cached.url;
            audioBlob = cached.blob;
            applyAudioPrefs(audioEl);
            return audioEl;
          }
          if (!requireBlob && audioEl?.isStreamPlayer) {
            applyAudioPrefs(audioEl);
            return audioEl;
          }
          if (
            !requireBlob
            && !selectedExternalAudio
            && typeof bgSession.readVideoAudioChunk === 'function'
            && workerPool?.active
          ) {
            const targetVideo = activeVideo;
            const targetCh = selectedAudioCh;
            const streamPlayer = createStrAudioStreamPlayer({
              totalDur,
              readChunk: (relSec, count) => bgSession.readVideoAudioChunk(
                targetVideo,
                relSec,
                count,
                targetCh !== null ? { filterCh: targetCh } : undefined
              ),
              decodeChunk: (chunk, prevState) => workerPool.decodeXaSectorChunk(chunk.raw, {
                sectors: chunk.sectors,
                sectorRaw: chunk.sectorRaw,
                subhdrOffset: chunk.subhdrOffset,
                channels: chunk.channels,
                sampleRate: chunk.sampleRate,
                mode: 'str',
                filterCh: targetCh !== null ? targetCh : (chunk.filterCh ?? null),
                prevState,
              }),
            });
            if (streamPlayer) {
              try {
                const first = await streamPlayer.prepare(currentIdx / fps);
                if (first && activeVideo === targetVideo && selectedAudioCh === targetCh && !selectedExternalAudio) {
                  disposeStreamAudio();
                  audioEl = streamPlayer;
                  audioUrl = null;
                  audioBlob = null;
                  applyAudioPrefs(audioEl);
                  return audioEl;
                }
              } catch { /* fall back to full WAV decode */ }
              streamPlayer.dispose();
            }
          }
          if (!audioLoading) {
            const targetVideo = activeVideo;
            const targetCh = selectedAudioCh;
            const targetExt = selectedExternalAudio;
            audioLoading = (async () => {
              let wav = null;
              if (targetExt) {
                if (typeof targetExt.decodeBlob === 'function') {
                  wav = await targetExt.decodeBlob();
                } else if (targetExt.track) {
                  if (workerPool?.active && typeof bgSession?.readXaTrackRaw === 'function') {
                    try {
                      const res = await workerPool.decodeXaTrackToWavWithPeaks(bgSession, targetExt.track);
                      if (res?.blob) wav = res.blob;
                    } catch { /* fall back to session decoder */ }
                  }
                  if (!wav && typeof bgSession?.decodeXaTrackToWavBlob === 'function') {
                    wav = await bgSession.decodeXaTrackToWavBlob(targetExt.track);
                  }
                }
              } else {
                if (workerPool?.active && typeof bgSession.readVideoAudioRaw === 'function') {
                  try {
                    const info = await bgSession.readVideoAudioRaw(targetVideo);
                    if (info?.raw?.length) {
                      const dec = await workerPool.decodeXaSectorsToWavBlob(info.raw, {
                        sectors: info.sectors,
                        sectorRaw: info.sectorRaw,
                        subhdrOffset: info.subhdrOffset,
                        channels: info.channels,
                        sampleRate: info.sampleRate,
                        mode: 'str',
                        filterCh: targetCh !== null ? targetCh : (info.filterCh ?? null),
                      });
                      if (dec?.blob) wav = dec.blob;
                    }
                  } catch { /* fall back to session decoder */ }
                }
                if (!wav && canAudio) {
                  wav = await bgSession.decodeVideoAudioToWavBlob(
                    targetVideo,
                    targetCh !== null ? { filterCh: targetCh } : undefined
                  );
                }
              }
              if (!wav) return null;
              const url = URL.createObjectURL(wav);
              objectUrls.push(url);
              const el = new Audio(url);
              el.preload = 'auto';
              applyAudioPrefs(el);
              audioCache.set(key, { url, blob: wav, el });
              if (activeVideo === targetVideo && selectedAudioCh === targetCh && selectedExternalAudio === targetExt) {
                const prevAudio = audioEl;
                const shouldResume = Boolean(playing && prevAudio && !prevAudio.paused);
                const resumeTime = prevAudio && Number.isFinite(prevAudio.currentTime)
                  ? prevAudio.currentTime
                  : currentIdx / Math.max(1, fps);
                disposeStreamAudio();
                audioEl = el;
                audioUrl = url;
                audioBlob = wav;
                if (shouldResume) {
                  el.currentTime = Math.max(0, resumeTime);
                  el.playbackRate = playbackRate;
                  applyAudioPrefs(el);
                  el.play().catch(() => {});
                }
              }
              return el;
            })().finally(() => { audioLoading = null; });
          }
          return audioLoading;
        };

        const prebufferFrames = async (startFrame, count, lSeq, pSeq) => {
          if (!activeVideo || isNativeMode) return false;
          const vKey = getVideoKey(activeVideo, activeIdx);
          const end = Math.min(totalFrames - 1, startFrame + Math.max(1, count) - 1);
          for (let i = startFrame; i <= end; i++) {
            if (!playing || lSeq !== loadSeq || pSeq !== playSeq) return false;
            if (!frameCache.has(i)) {
              const dec = await decodeFrameData(activeVideo, i, vKey);
              if (!playing || lSeq !== loadSeq || pSeq !== playSeq) return false;
              if (dec?.entry) setCachedFrame(frameCache, i, dec.entry);
            }
          }
          return true;
        };

        const startPlayback = async ({ allowRestartFromEnd = true } = {}) => {
          if (!activeVideo || isNativeMode || playing) return;
          const seqAtStart = loadSeq;
          const pSeqAtStart = ++playSeq;
          playing = true;
          setPlayIcon('#i-pause');
          setBuffering(true);

          if (currentIdx >= totalFrames - 1) {
            if (!allowRestartFromEnd && !looping) {
              stopPlayback();
              await showFrame(Math.max(0, totalFrames - 1), seqAtStart);
              return;
            }
            currentIdx = 0;
            await showFrame(0, seqAtStart, pSeqAtStart);
            if (seqAtStart !== loadSeq || pSeqAtStart !== playSeq) return;
          }

          const launchPrebuffer = Math.min(PREBUFFER_FRAMES, frameCache.has(currentIdx) ? 2 : 3);
          const [a, ready] = await Promise.all([
            ensureAudio(),
            prebufferFrames(currentIdx, launchPrebuffer, seqAtStart, pSeqAtStart),
          ]);
          if (!ready || seqAtStart !== loadSeq || pSeqAtStart !== playSeq) return;

          setBuffering(false);
          const startEntry = frameCache.get(currentIdx);
          if (startEntry) drawFrameEntry(startEntry, currentIdx);

          if (a) {
            const maxAudioS = Number.isFinite(a.duration) && a.duration > 0
              ? Math.max(0, a.duration - 0.05)
              : (totalDur > 0 ? Math.max(0, totalDur - 0.05) : Infinity);
            const seekAudioS = Math.max(0, Math.min(maxAudioS, currentIdx / fps));
            a.currentTime = seekAudioS;
            applyAudioPrefs(a);
            if (seekAudioS < maxAudioS) a.play().catch(() => {});
          }

          let startMs = performance.now() - ((currentIdx / fps) * 1000) / playbackRate;
          let rebuffering = false;
          let lastRebufferMs = 0;
          pumpPrefetch(seqAtStart, pSeqAtStart);

          const tick = () => {
            if (!playing || seqAtStart !== loadSeq || pSeqAtStart !== playSeq) return;

            if (rebuffering || scrubbing) {
              rafId = requestAnimationFrame(tick);
              return;
            }

            // Read live audioEl every frame so swapping streamPlayer -> WAV Audio during CC Translate stays audible.
            const liveAudio = audioEl;
            const audioActive = liveAudio && Number.isFinite(liveAudio.currentTime);
            const audioEnded = Boolean(audioActive && liveAudio.ended);
            let elapsedS;
            if (audioActive && !liveAudio.paused && !audioEnded && liveAudio.currentTime > 0) {
              elapsedS = liveAudio.currentTime;
              startMs = performance.now() - (elapsedS * 1000) / playbackRate;
            } else {
              elapsedS = ((performance.now() - startMs) / 1000) * playbackRate;
            }

            let target = Math.floor(elapsedS * fps);
            const reachedEnd = (audioEnded && target >= totalFrames - 2)
              || (target >= totalFrames && (!audioActive || a.paused || audioEnded || elapsedS >= totalDur));

            if (reachedEnd) {
              if (looping) {
                currentIdx = 0;
                displayedIdx = -1;
                startMs = performance.now();
                const zero = frameCache.get(0);
                if (zero) drawFrameEntry(zero, 0);
                else {
                  priorityTarget = 0;
                  pumpPrefetch(seqAtStart, pSeqAtStart);
                }
                if (a) {
                  a.currentTime = 0;
                  a.play().catch(() => {});
                }
                rafId = requestAnimationFrame(tick);
                return;
              }
              const doneSeq = loadSeq;
              stopPlayback();
              showFrame(totalFrames - 1, doneSeq, null);
              return;
            }

            if (target >= totalFrames) target = totalFrames - 1;
            if (target !== currentIdx) {
              const cached = frameCache.get(target);
              if (cached) {
                drawFrameEntry(cached, target);
                pumpPrefetch(seqAtStart, pSeqAtStart);
              } else {
                // Emulator-style A/V sync: keep audio playing smoothly, track the live playhead,
                // show the newest cached frame <= target, and skip stale frames by prioritizing target.
                currentIdx = target;
                setScrubValue(target);
                updateReadout(target);
                for (let back = target - 1; back > displayedIdx && back >= 0; back--) {
                  const prevEntry = frameCache.get(back);
                  if (prevEntry) {
                    drawFrameEntry(prevEntry, back, { skipHud: true });
                    break;
                  }
                }
                const nowMs = performance.now();
                const severelyStalled = displayedIdx >= 0
                  && (target - displayedIdx > STALL_REBUFFER_LAG)
                  && (nowMs - lastRebufferMs > REBUFFER_COOLDOWN_MS);
                if (severelyStalled) {
                  rebuffering = true;
                  lastRebufferMs = nowMs;
                  setBuffering(true);
                  priorityTarget = target;
                  if (a && !a.paused) a.pause();
                  prebufferFrames(target, PREBUFFER_FRAMES, seqAtStart, pSeqAtStart).then((ok) => {
                    if (!ok || !playing || seqAtStart !== loadSeq || pSeqAtStart !== playSeq) return;
                    const entry = frameCache.get(target);
                    if (entry) drawFrameEntry(entry, target);
                    startMs = performance.now() - (target / fps) * 1000;
                    if (a) {
                      a.currentTime = target / fps;
                      a.play().catch(() => {});
                    }
                    rebuffering = false;
                    setBuffering(false);
                    pumpPrefetch(seqAtStart, pSeqAtStart);
                  });
                } else {
                  priorityTarget = target;
                  pumpPrefetch(seqAtStart, pSeqAtStart);
                }
              }
            } else {
              pumpPrefetch(seqAtStart, pSeqAtStart);
            }
            rafId = requestAnimationFrame(tick);
          };
          rafId = requestAnimationFrame(tick);
        };

        const togglePlay = () => {
          if (isNativeMode) {
            if (nativeVideoEl.paused) nativeVideoEl.play().catch(() => {});
            else nativeVideoEl.pause();
            return;
          }
          if (playing) stopPlayback();
          else startPlayback();
        };

        const selectVideo = async (idx, { autoPlay = false } = {}) => {
          const safeIdx = ((idx % videos.length) + videos.length) % videos.length;
          const v = videos[safeIdx];
          if (!v) return;
          const seq = ++loadSeq;
          subAbortController?.abort();
          subAbortController = null;
          forceAsrOnNextRun = false;
          stopPlayback();
          activeIdx = safeIdx;
          activeVideo = v;
          disposeStreamAudio();
          audioEl = null;
          audioUrl = null;
          audioBlob = null;
          audioLoading = null;
          displayedIdx = -1;

          rowEls.forEach((el, i) => el.classList.toggle('active', i === safeIdx));
          deckTitle.textContent = v.name || v.path || 'video.str';
          deckMeta.textContent = describeVideo(v);
          emitVideoSelection(v);
          const hasEmbeddedAudio = canAudio && (v.audioSectors || 0) > 0;
          selectedExternalAudio = null;
          selectedAudioCh = null;
          audioChSelect.innerHTML = '';
          const populateAudioSelector = async () => {
            const chIds = Array.isArray(v.audioChannelIds) ? v.audioChannelIds : [];
            const declaredTracks = Array.isArray(v.audioTracks) ? v.audioTracks : [];
            audioChSelect.innerHTML = '';
            if (hasEmbeddedAudio && chIds.length > 1) {
              selectedAudioCh = chIds[0];
              for (const ch of chIds) {
                const o = document.createElement('option');
                o.value = `ch:${ch}`;
                o.textContent = `CH ${ch}`;
                audioChSelect.appendChild(o);
              }
              audioChSelect.value = `ch:${selectedAudioCh}`;
              audioChSelect.hidden = false;
              volWrap.hidden = false;
              fillExportOptions(true);
              return;
            }
            if (declaredTracks.length > 0) {
              const noneOpt = document.createElement('option');
              noneOpt.value = '';
              noneOpt.textContent = '—';
              audioChSelect.appendChild(noneOpt);
              declaredTracks.forEach((tr, i) => {
                const o = document.createElement('option');
                o.value = `ext:${i}`;
                o.textContent = tr.label || tr.lang || `Audio ${i + 1}`;
                audioChSelect.appendChild(o);
              });
              audioChSelect.hidden = false;
              volWrap.hidden = !hasEmbeddedAudio;
              fillExportOptions(hasEmbeddedAudio);
              return;
            }
            // Silent STR: optionally expose disc XA tracks so multi-language audio overlays can be previewed/muxed.
            if (!hasEmbeddedAudio && typeof bgSession?.scanXaTracks === 'function') {
              const xaList = await loadExternalXaTracks();
              if (seq !== loadSeq) return;
              if (xaList.length > 0) {
                const noneOpt = document.createElement('option');
                noneOpt.value = '';
                noneOpt.textContent = 'Mute';
                audioChSelect.appendChild(noneOpt);
                xaList.forEach((tr, i) => {
                  const srcName = tr.sourcePath ? tr.sourcePath.split(/[\\/]/).pop() : 'XA';
                  const o = document.createElement('option');
                  o.value = `xa:${i}`;
                  o.textContent = `${srcName} CH${tr.ch}`;
                  audioChSelect.appendChild(o);
                });
                audioChSelect.hidden = false;
                volWrap.hidden = true;
                fillExportOptions(false);
                return;
              }
            }
            audioChSelect.hidden = true;
            volWrap.hidden = !hasEmbeddedAudio;
            fillExportOptions(hasEmbeddedAudio);
          };
          audioChSelect.hidden = true;
          volWrap.hidden = !hasEmbeddedAudio;
          fillExportOptions(hasEmbeddedAudio);
          void populateAudioSelector();

          // Native blob path (future MP4/WebM modules)
          if (canBlob) {
            try {
              const blob = await bgSession.decodeVideoToBlob(v);
              if (seq !== loadSeq) return;
              if (blob) {
                const url = URL.createObjectURL(blob);
                objectUrls.push(url);
                isNativeMode = true;
                canvasHost.hidden = true;
                nativeVideoEl.hidden = false;
                nativeVideoEl.src = url;
                controls.hidden = true;
                if (inspectBtn) inspectBtn.hidden = true;
                if (autoPlay) nativeVideoEl.play().catch(() => {});
                return;
              }
            } catch { /* fall through to frame player */ }
          }

          isNativeMode = false;
          nativeVideoEl.hidden = true;
          canvasHost.hidden = false;
          controls.hidden = false;
          if (inspectBtn) inspectBtn.hidden = false;

          const key = getVideoKey(v, safeIdx);
          if (!videoFrameCaches.has(key)) videoFrameCaches.set(key, new Map());
          frameCache = videoFrameCaches.get(key);
          fps = Number(v.fps || 15);
          totalFrames = Number(v.frameCount || 1);
          totalDur = v.durationS || totalFrames / fps;
          currentIdx = 0;

          if (!frameCache.has(0)) {
            deckMeta.textContent = t('video.decoding');
            let first = null;
            try {
              first = await decodeFrameData(v, 0, key);
            } catch (err) {
              if (seq !== loadSeq) return;
              deckMeta.textContent = `${t('video.decodeError')} (${err?.message || err})`;
              return;
            }
            if (seq !== loadSeq) return;
            if (!first?.entry) {
              deckMeta.textContent = t('video.decodeError');
              return;
            }
            totalFrames = Number(first.totalFrames || totalFrames || 1);
            fps = Number(first.fps || fps || 15);
            v.frameCount = totalFrames;
            v.fps = fps;
            v.durationS = +(totalFrames / fps).toFixed(2);
            totalDur = v.durationS;
            deckMeta.textContent = describeVideo(v);
            setCachedFrame(frameCache, 0, first.entry);
          }

          scrub.max = String(Math.max(0, totalFrames - 1));
          lastScrubVal = '';
          lastScrubPct = '';
          lastCurTimeText = '';
          lastDurTimeText = '';
          lastCounterText = '';
          setScrubValue(0);
          scrub.setAttribute('aria-label', `${v.name || 'video'} frame`);
          const existingCues = subtitleCuesByKey.get(key);
          subStatusEl.textContent = existingCues?.length ? `${existingCues.length} cues` : 'Experimental';
          fillExportOptions(hasActiveAudioSource(v), Boolean(existingCues?.length));
          await showFrame(0, seq);
          if (v.fastProbe && seq === loadSeq && !playing) {
            if (warmProbeTimer) clearTimeout(warmProbeTimer);
            const warmKey = key;
            warmProbeTimer = setTimeout(() => {
              warmProbeTimer = null;
              if (seq !== loadSeq || !v.fastProbe) return;
              const warmCall = typeof bgSession.readVideoFrameBytes === 'function'
                ? bgSession.readVideoFrameBytes(v, Math.min(1, Math.max(0, totalFrames - 1)))
                : (canFrame ? bgSession.decodeVideoFrame(v, Math.min(1, Math.max(0, totalFrames - 1))) : null);
              if (warmCall?.then) {
                warmCall.then((res) => {
                  if (seq !== loadSeq || !res) return;
                  syncVideoMetaFromDecode(v, safeIdx, res.totalFrames, res.fps, false);
                }).catch(() => {});
              }
              void warmKey;
            }, 140);
          }
          if (autoPlay && seq === loadSeq) startPlayback();
        };

        prevBtn.addEventListener('click', () => selectVideo(activeIdx - 1));
        nextBtn.addEventListener('click', () => selectVideo(activeIdx + 1));
        playBtn.addEventListener('click', togglePlay);
        canvasHost.addEventListener('click', togglePlay);
        fullscreenBtn.addEventListener('click', () => { void setFullscreenState(!(isFullscreen || document.fullscreenElement === fsTarget)); });
        pipBtn.addEventListener('click', () => { void setPipState(!pipOpen); });
        playlistToggleBtn.addEventListener('click', () => {
          if (isFullscreen || document.fullscreenElement === fsTarget) {
            syncPlaylistHiddenState(!fsTarget.classList.contains('playlist-hidden'));
          } else {
            window.dispatchEvent(new CustomEvent('rdk-pg:toggle-left-pane'));
          }
        });

        loopBtn.addEventListener('click', () => {
          looping = !looping;
          loopBtn.classList.toggle('active', looping);
        });

        speedSelect.addEventListener('change', () => {
          playbackRate = Number(speedSelect.value) || 1;
          if (audioEl) audioEl.playbackRate = playbackRate;
          if (!nativeVideoEl.hidden) nativeVideoEl.playbackRate = playbackRate;
        });

        audioChSelect.addEventListener('change', async () => {
          const val = String(audioChSelect.value || '');
          const wasPlaying = playing;
          const resumeIdx = currentIdx;
          if (audioEl) audioEl.pause();
          disposeStreamAudio();
          audioEl = null;
          audioUrl = null;
          audioBlob = null;
          audioLoading = null;

          if (val.startsWith('ch:')) {
            const nextCh = Number(val.slice(3));
            selectedAudioCh = Number.isFinite(nextCh) ? nextCh : null;
            selectedExternalAudio = null;
          } else if (val.startsWith('ext:')) {
            const idx = Number(val.slice(4));
            const tr = activeVideo?.audioTracks?.[idx] || null;
            selectedAudioCh = null;
            selectedExternalAudio = tr ? { id: tr.id || `ext-${idx}`, label: tr.label || tr.lang || `Audio ${idx + 1}`, track: tr.track || null, decodeBlob: tr.decodeBlob || null } : null;
          } else if (val.startsWith('xa:')) {
            const idx = Number(val.slice(3));
            const tr = externalXaTracksCache?.[idx] || null;
            selectedAudioCh = null;
            selectedExternalAudio = tr ? { id: `${tr.sourcePath || 'xa'}:${tr.ch}:${tr.track}`, label: `CH${tr.ch}`, track: tr } : null;
          } else {
            selectedAudioCh = null;
            selectedExternalAudio = null;
          }

          const hasNow = hasActiveAudioSource(activeVideo);
          volWrap.hidden = !hasNow;
          fillExportOptions(hasNow);
          if (!hasNow) return;
          await ensureAudio();
          if (audioEl) {
            audioEl.currentTime = resumeIdx / fps;
            applyAudioPrefs(audioEl);
            if (wasPlaying && playing) audioEl.play().catch(() => {});
          }
        });

        const beginScrub = () => {
          if (scrubbing) return;
          scrubbing = true;
          wasPlayingBeforeScrub = playing;
          if (audioEl && !audioEl.paused) audioEl.pause();
        };

        const setSubtitleRunningUi = (running) => {
          subtitleBusy = Boolean(running);
          const skipTr = subModeSelect.value === 'en';
          subRunBtn.textContent = running ? 'Stop' : (skipTr ? 'CC · Transcribe' : 'CC · Translate');
          subRunBtn.classList.toggle('active', Boolean(running));
          subRunBtn.disabled = false;
          subAsrSelect.disabled = Boolean(running);
          subEngineSelect.disabled = skipTr;
        };

        const runSubtitleTranslation = async ({ forceRetranscribe = false } = {}) => {
          if (subtitleBusy) {
            subAbortController?.abort();
            return;
          }
          if (!activeVideo) return;
          const v = activeVideo;
          const vKey = getVideoKey(v, activeIdx);
          const asrModelId = subAsrSelect.value || 'tinyasr';
          const wantsTranslation = subModeSelect.value !== 'en';
          const engId = subEngineSelect.value || 'bergamot';
          selectedSubAsr = asrModelId;
          selectedSubEngine = engId;
          try { localStorage.setItem(SUB_ASR_KEY, asrModelId); } catch { /* ignore */ }
          try { localStorage.setItem(SUB_ENGINE_KEY, engId); } catch { /* ignore */ }
          if (wantsTranslation) {
            const avail = getEngineAvailability(engId, { sourceLang: 'en', targetLang: subTargetLang });
            if (!avail.available) {
              setSubStatus(avail.reason === 'firefox-unexposed'
                ? 'Firefox: use Bergamot'
                : 'Engine unavailable');
              return;
            }
            // Pre-warm Chrome Native Translator inside the click gesture before async waits expire activation.
            if (engId === 'native-translator') {
              void warmNativeTranslator('en', subTargetLang, (msg) => {
                if (activeVideo === v) setSubStatus(msg);
              });
            }
            if (engId === 'nllb-200-600m' && isFirefoxBrowser()) {
              setSubStatus('Note: NLLB-200 uses heavy WASM RAM on Firefox — Opus ES is safer');
            }
          }

          const shouldRetranscribe = forceRetranscribe || forceAsrOnNextRun;
          forceAsrOnNextRun = false;
          const controller = new AbortController();
          subAbortController = controller;
          setSubtitleRunningUi(true);

          try {
            let runSummary = null;
            let cues = !shouldRetranscribe ? subtitleCuesByKey.get(vKey) : null;
            if (!cues?.length) {
              if (!hasActiveAudioSource(v)) {
                throw new Error('No audio track found in this video.');
              }
              setSubStatus('Extracting audio…');
              await ensureAudio({ requireBlob: true });
              if (controller.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
              if (!audioBlob) throw new Error('Audio WAV export unavailable.');

              cues = await streamTranscribeAndTranslateAudioBlob(audioBlob, {
                asrModelId,
                engineId: engId,
                getEngineId: () => selectedSubEngine,
                sourceLang: 'en',
                targetLang: wantsTranslation ? subTargetLang : 'en',
                audioPreset: subtitleAudioPreset,
                contextMode: subtitleContextMode,
                skipTranslation: !wantsTranslation,
                prioritySec: currentIdx / Math.max(1, fps),
                glossary: subtitleGlossary,
                signal: controller.signal,
                onStatus: (msg) => {
                  if (!controller.signal.aborted && activeVideo === v) {
                    setSubStatus(msg, { detail: `asr=${asrModelId} prep=${subtitleAudioPreset} ctx=${subtitleContextMode} eng=${selectedSubEngine || engId} mode=${subModeSelect.value} clip=${vKey}` });
                  }
                },
                onCuesUpdate: (accumulated, meta = null) => {
                  if (controller.signal.aborted || activeVideo !== v) return;
                  subtitleCuesByKey.set(vKey, accumulated);
                  emitCachedTranscript(v, vKey, accumulated);
                  fillExportOptions(hasActiveAudioSource(v), accumulated.length > 0);
                  if (isSubDevDiagOn() && meta) {
                    console.info(`[RDK.PG SubDiag] cues=${accumulated.length} win=${meta.completedWindows}/${meta.totalWindows} eng=${meta.engineId} trErr=${meta.translationErrors || 0}${meta.lastTranslationError ? ` (${meta.lastTranslationError})` : ''}`);
                  }
                  updateReadout(currentIdx);
                },
                onSummary: (summary) => {
                  runSummary = summary;
                },
              });
              if (controller.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
              subtitleCuesByKey.set(vKey, cues);
              emitCachedTranscript(v, vKey, cues);
            } else if (wantsTranslation) {
              await translateCues(cues, {
                engineId: selectedSubEngine || engId,
                sourceLang: 'en',
                targetLang: subTargetLang,
                glossary: subtitleGlossary,
                signal: controller.signal,
                onStatus: (msg) => {
                  if (!controller.signal.aborted && activeVideo === v) {
                    setSubStatus(msg);
                  }
                },
              });
            }
            if (activeVideo !== v) return;
            if (!cues.length) {
              const chTag = selectedAudioCh !== null ? `ch ${selectedAudioCh}` : 'audio';
              const rms = runSummary ? runSummary.rms.toFixed(3) : null;
              const peak = runSummary ? runSummary.peak.toFixed(3) : null;
              const quietHint = runSummary && runSummary.peak < 0.05 ? ' · quiet — try Whisper Base' : '';
              setSubStatus(rms !== null
                ? `No speech detected (${chTag} · RMS ${rms} · peak ${peak}${quietHint})`
                : 'No speech detected');
              return;
            }
            if (wantsTranslation && runSummary?.translationErrors > 0) {
              const rawErr = String(runSummary.lastTranslationError || 'failed');
              const shortErr = rawErr.slice(0, 72);
              setSubStatus(`${cues.length} cues · ${asrModelId} (EN only — ${selectedSubEngine}: ${shortErr})`, {
                detail: `errors=${runSummary.translationErrors} rms=${runSummary.rms?.toFixed?.(3) ?? '?'} peak=${runSummary.peak?.toFixed?.(3) ?? '?'} ${rawErr}`,
                level: 'warn',
              });
            } else {
              const ctxParts = [];
              if (runSummary?.speakerCount) ctxParts.push(`${runSummary.speakerCount} spk`);
              if (runSummary?.contextEvents) ctxParts.push(`${runSummary.contextEvents} ev`);
              const ctxTag = ctxParts.length ? ` · ${ctxParts.join(' · ')}` : '';
              const extraDiag = runSummary
                ? `dur=${runSummary.durationSec?.toFixed?.(1) ?? '?'}s rms=${runSummary.rms?.toFixed?.(3) ?? '?'} peak=${runSummary.peak?.toFixed?.(3) ?? '?'} ctx=${subtitleContextMode} spk=${runSummary.speakerCount || 0} ev=${runSummary.contextEvents || 0}${runSummary.contextError ? ` ctxErr=${runSummary.contextError}` : ''} style=${subtitleStyle}`
                : `style=${subtitleStyle}`;
              setSubStatus(wantsTranslation
                ? `${cues.length} cues · ${asrModelId} · ${selectedSubEngine}${ctxTag}`
                : `${cues.length} cues · ${asrModelId} (EN)${ctxTag}`, { detail: extraDiag });
            }
            emitCachedTranscript(v, vKey, cues);
            fillExportOptions(hasActiveAudioSource(v), true);
            updateReadout(currentIdx);
          } catch (err) {
            if (err?.name === 'AbortError') {
              const partial = subtitleCuesByKey.get(vKey);
              setSubStatus(partial?.length ? `${partial.length} cues (stopped)` : 'Stopped');
            } else {
              setSubStatus(err?.message || 'Subtitle error');
            }
          } finally {
            if (subAbortController === controller) {
              subAbortController = null;
            }
            setSubtitleRunningUi(false);
          }
        };

        syncSubtitleModeUi();
        subRunBtn.addEventListener('click', () => { void runSubtitleTranslation({ forceRetranscribe: false }); });
        subAsrSelect.addEventListener('change', () => {
          selectedSubAsr = subAsrSelect.value || 'tinyasr';
          try { localStorage.setItem(SUB_ASR_KEY, selectedSubAsr); } catch { /* ignore */ }
          forceAsrOnNextRun = true;
        });
        subEngineSelect.addEventListener('change', () => {
          selectedSubEngine = subEngineSelect.value || 'bergamot';
          try { localStorage.setItem(SUB_ENGINE_KEY, selectedSubEngine); } catch { /* ignore */ }
          if (subtitleBusy) {
            updateReadout(currentIdx);
            return;
          }
          if (subModeSelect.value !== 'en' && activeVideo && subtitleCuesByKey.get(getVideoKey(activeVideo, activeIdx))?.length) {
            void runSubtitleTranslation({ forceRetranscribe: false });
          }
        });
        subModeSelect.addEventListener('change', () => {
          syncSubtitleModeUi();
          applySubtitleOverlayClasses();
          updateReadout(currentIdx);
        });

        const onVideoTextToggle = (ev) => {
          videoTextEnabled = Boolean(ev?.detail?.enabled);
          subtitleBar.hidden = !videoTextEnabled;
          updateReadout(currentIdx);
        };
        window.addEventListener('rdk-pg:video-text-toggle', onVideoTextToggle);
        cleanups.push(() => window.removeEventListener('rdk-pg:video-text-toggle', onVideoTextToggle));

        const finishScrub = () => {
          if (!scrubbing) return;
          scrubbing = false;
          const idx = Math.max(0, Math.min(totalFrames - 1, Number(scrub.value) || 0));
          currentIdx = idx;
          displayedIdx = frameCache.has(idx) ? idx : -1;
          const resume = wasPlayingBeforeScrub;
          wasPlayingBeforeScrub = false;
          if (!resume) return;
          if (idx >= totalFrames - 1 && !looping) {
            stopPlayback();
            void showFrame(totalFrames - 1);
            return;
          }
          stopPlayback();
          void startPlayback({ allowRestartFromEnd: false });
        };

        scrub.addEventListener('pointerdown', beginScrub);
        scrub.addEventListener('touchstart', beginScrub, { passive: true });
        scrub.addEventListener('pointercancel', finishScrub);
        scrub.addEventListener('touchcancel', finishScrub, { passive: true });
        scrub.addEventListener('input', () => {
          if (!scrubbing) beginScrub();
          const idx = Math.max(0, Math.min(totalFrames - 1, Number(scrub.value) || 0));
          currentIdx = idx;
          updateReadout(idx);
          if (audioEl) audioEl.currentTime = idx / fps;
          void showFrame(idx);
        });
        scrub.addEventListener('change', finishScrub);
        scrub.addEventListener('pointerup', finishScrub);
        scrub.addEventListener('touchend', finishScrub);

        const syncVolumeUi = () => {
          const effective = muted ? 0 : volume;
          const nextVol = String(effective);
          if (volSlider.value !== nextVol) volSlider.value = nextVol;
          const pctStr = `${Math.round(effective * 100)}%`;
          if (lastVolPct !== pctStr) {
            lastVolPct = pctStr;
            volSlider.style.setProperty('--seek-progress', pctStr);
          }
          const nextMuteHref = effective === 0 ? '#i-volume-off' : '#i-volume';
          if (lastMuteHref !== nextMuteHref) {
            lastMuteHref = nextMuteHref;
            muteUseEl?.setAttribute('href', nextMuteHref);
          }
          muteBtn.classList.toggle('active', effective === 0);
        };
        syncVolumeUi();

        muteBtn.addEventListener('click', () => {
          muted = !muted;
          if (!muted && volume === 0) volume = 0.8;
          if (audioEl) applyAudioPrefs(audioEl);
          syncVolumeUi();
          writeSharedVolume(volume, muted);
        });

        volSlider.addEventListener('input', () => {
          volume = Math.max(0, Math.min(1, Number(volSlider.value) || 0));
          muted = volume === 0;
          if (audioEl) applyAudioPrefs(audioEl);
          syncVolumeUi();
          writeSharedVolume(volume, muted);
        });

        const getCachedOrDecodeFrame = async (targetVideo, targetCache, frameIdx) => {
          const cached = targetCache.get(frameIdx);
          if (cached) return entryToCanvas(cached);
          const dec = await decodeFrameData(targetVideo, frameIdx, getVideoKey(targetVideo));
          if (dec?.entry) {
            setCachedFrame(targetCache, frameIdx, dec.entry);
            return entryToCanvas(dec.entry);
          }
          return null;
        };

        exportSelect.addEventListener('change', async () => {
          const action = exportSelect.value;
          exportSelect.value = '';
          if (!action || !activeVideo || exporting) return;
          exporting = true;
          exportSelect.disabled = true;
          exportAbortController = new AbortController();
          cancelExportBtn.hidden = false;
          const prevMeta = describeVideo(activeVideo);
          const stem = (activeVideo.name || 'video').replace(/\.[^.]+$/, '');
          try {
            stopPlayback();
            if (action === 'wav') {
              deckMeta.textContent = `${t('video.exporting')} WAV…`;
              await ensureAudio({ requireBlob: true });
              if (exportAbortController.signal.aborted) throw new DOMException('Export cancelled.', 'AbortError');
              if (audioBlob) triggerBlobDownload(audioBlob, `${stem}.wav`);
              deckMeta.textContent = t('video.exportDone');
            } else if (action === 'srt' || action === 'vtt' || action === 'plot-transcript') {
              const vKey = getVideoKey(activeVideo, activeIdx);
              const cues = subtitleCuesByKey.get(vKey) || [];
              if (!cues.length) throw new Error('Generate subtitles first.');
              const exportLang = subModeSelect.value === 'en' ? '' : subTargetLang;
              if (action === 'srt') {
                const srt = cuesToSrt(cues, { lang: exportLang });
                triggerBlobDownload(new Blob([srt], { type: 'application/x-subrip' }), `${stem}${exportLang ? `.${exportLang}` : ''}.srt`);
              } else if (action === 'vtt') {
                const vtt = cuesToVtt(cues, { lang: exportLang });
                triggerBlobDownload(new Blob([vtt], { type: 'text/vtt' }), `${stem}${exportLang ? `.${exportLang}` : ''}.vtt`);
              } else {
                const db = cuesToPlotTranscriptDB(cues, {
                  projectTitle: config?.name || config?.title || 'RDK.PG Video',
                  videoRef: activeVideo.path || activeVideo.name || stem,
                  sourceLang: 'en',
                  glossary: subtitleGlossary,
                });
                triggerBlobDownload(new Blob([`${JSON.stringify(db, null, 2)}\n`], { type: 'application/json' }), `${stem}.plottranscript.json`);
              }
              deckMeta.textContent = t('video.exportDone');
            } else if (action === 'png') {
              await exportCanvasToPng(canvasHost, `${stem}_${String(currentIdx).padStart(3, '0')}.png`);
              deckMeta.textContent = t('video.exportDone');
            } else if (action === 'frames-zip') {
              const targetVideo = activeVideo;
              const targetCache = frameCache;
              const startedAt = performance.now();
              await exportFramesToZip({
                totalFrames,
                baseName: stem,
                signal: exportAbortController.signal,
                getFrameCanvas: async (i) => {
                  if (exportAbortController?.signal.aborted) throw new DOMException('Export cancelled.', 'AbortError');
                  return getCachedOrDecodeFrame(targetVideo, targetCache, i);
                },
                onProgress: (done, tot) => {
                  deckMeta.textContent = `${t('video.exporting')} ZIP ${done}/${tot}${formatProgressEta(done, tot, startedAt)}`;
                },
              });
              deckMeta.textContent = t('video.exportDone');
            } else if (action === 'webm') {
              const targetVideo = activeVideo;
              const targetCache = frameCache;
              const hasAudio = hasActiveAudioSource(targetVideo);
              if (hasAudio) {
                deckMeta.textContent = `${t('video.exporting')} audio…`;
                await ensureAudio({ requireBlob: true });
                if (exportAbortController.signal.aborted) throw new DOMException('Export cancelled.', 'AbortError');
              }
              const canWorkerI420 = Boolean(workerPool?.active && typeof bgSession.readVideoFrameBytes === 'function');
              let encStartedAt = 0;
              const res = await exportStrToWebm({
                totalFrames,
                fps,
                width: targetVideo.width || canvasHost.width,
                height: targetVideo.height || canvasHost.height,
                audioBlob: hasAudio ? audioBlob : null,
                filename: `${stem}.webm`,
                signal: exportAbortController.signal,
                getFrameI420: canWorkerI420
                  ? async (i) => {
                      const bs = await bgSession.readVideoFrameBytes(targetVideo, i);
                      if (!bs?.bytes?.length) return null;
                      return workerPool.decodeMdecBsI420(bs.bytes, { width: bs.width, height: bs.height });
                    }
                  : null,
                getFrameCanvas: (i) => getCachedOrDecodeFrame(targetVideo, targetCache, i),
                onProgress: (phase, done, tot) => {
                  if (phase === 'encode' && !encStartedAt) encStartedAt = performance.now();
                  const tag = phase === 'audio' ? 'Audio' : (phase === 'decode' ? 'Decode' : 'WebM');
                  const eta = phase === 'encode' ? formatProgressEta(done, tot, encStartedAt) : '';
                  deckMeta.textContent = `${t('video.exporting')} ${tag} ${done}/${tot}${eta}`;
                },
              });
              deckMeta.textContent = res?.encoderLabel
                ? `${t('video.exportDone')} (${res.encoderLabel})`
                : t('video.exportDone');
            } else if (action === 'avi-mjpeg') {
              const targetVideo = activeVideo;
              const hasAudio = hasActiveAudioSource(targetVideo);
              if (hasAudio) {
                deckMeta.textContent = `${t('video.exporting')} audio…`;
                await ensureAudio({ requireBlob: true });
                if (exportAbortController.signal.aborted) throw new DOMException('Export cancelled.', 'AbortError');
              }
              if (!workerPool?.active || typeof bgSession.readVideoFrameBytes !== 'function') {
                throw new Error('Zero-IDCT MJPEG export requires Worker bitstream access.');
              }
              let encStartedAt = 0;
              const res = await exportStrToAviMjpeg({
                totalFrames,
                fps,
                width: targetVideo.width || canvasHost.width,
                height: targetVideo.height || canvasHost.height,
                audioBlob: hasAudio ? audioBlob : null,
                filename: `${stem}.avi`,
                signal: exportAbortController.signal,
                getFrameJpeg: async (i) => {
                  const bs = await bgSession.readVideoFrameBytes(targetVideo, i);
                  if (!bs?.bytes?.length) return null;
                  return workerPool.transcodeMdecBsJpeg(bs.bytes, { width: bs.width, height: bs.height });
                },
                onProgress: (_phase, done, tot) => {
                  if (!encStartedAt) encStartedAt = performance.now();
                  deckMeta.textContent = `${t('video.exporting')} AVI ${done}/${tot}${formatProgressEta(done, tot, encStartedAt)}`;
                },
              });
              deckMeta.textContent = res?.encoderLabel
                ? `${t('video.exportDone')} (${res.encoderLabel})`
                : t('video.exportDone');
            }
          } catch (err) {
            if (err?.name === 'AbortError') {
              deckMeta.textContent = t('video.exportCancelled');
            } else {
              deckMeta.textContent = `${t('video.exportError')}: ${err?.message || err}`;
            }
          } finally {
            exportAbortController = null;
            cancelExportBtn.hidden = true;
            exporting = false;
            exportSelect.disabled = false;
            setTimeout(() => {
              if (!exporting && activeVideo) deckMeta.textContent = prevMeta;
            }, 2200);
          }
        });

        if (inspectBtn) {
          inspectBtn.addEventListener('click', async () => {
            stopPlayback();
            if (isFullscreen || document.fullscreenElement === fsTarget) {
              await setFullscreenState(false);
            }
            const snap = document.createElement('canvas');
            snap.width = canvasHost.width;
            snap.height = canvasHost.height;
            snap.getContext('2d').drawImage(canvasHost, 0, 0);
            onInspectImage({
              name: `${activeVideo?.name || 'STR'} #${currentIdx + 1}`,
              meta: `${snap.width}×${snap.height} · Frame ${currentIdx + 1}/${totalFrames}`,
              canvas: snap,
            });
          });
        }

        videos.forEach((v, idx) => {
          const row = document.createElement('button');
          row.type = 'button';
          row.className = 'track-row';
          row.dataset.videoName = v.name || v.path || '';
          const icon = document.createElement('span');
          icon.className = 'track-icon';
          icon.innerHTML = '<svg class="ic"><use href="#i-video"/></svg>';
          const main = document.createElement('div');
          main.className = 'track-main';
          const name = document.createElement('span');
          name.className = 'track-name';
          name.textContent = v.name || v.path || 'video.str';
          const sub = document.createElement('span');
          sub.className = 'track-sub';
          sub.textContent = describeVideo(v);
          main.append(name, sub);
          const dur = document.createElement('span');
          dur.className = 'track-dur';
          dur.textContent = v.durationS ? `~${v.durationS}s` : `${v.frameCount || '?'}f`;
          row.append(icon, main, dur);
          row.addEventListener('click', () => selectVideo(idx));
          rowEls.push(row);
          rowSubEls.push(sub);
          rowDurEls.push(dur);
          playlist.appendChild(row);
        });

        strList.appendChild(playlist);
        if (mediaStage) {
          mediaStage.append(deck, deckPlaceholder);
          mediaStage.classList.add('has-media-deck');
        }
        strList.classList.add('has-video-deck');
        strList._selectVideoByName = (targetName) => {
          const idx = videos.findIndex((v) => (v.name || v.path || '') === targetName);
          if (idx >= 0) {
            selectVideo(idx);
            deck.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
        };
        // Never block .BS screens or Demo Input sections behind frame-0 video decoding.
        void selectVideo(0).catch(() => {});
      }
    }
  } else {
    strMeta.textContent = `${cfgVideos.length} · ${t('video.pendingModule')}`;
    if (cfgVideos.length) {
      strList.appendChild(makeNoteRow(t('video.pendingStrNote')));
      for (const vPath of cfgVideos) {
        strList.appendChild(makeDeclarativeRow(vPath, 'STR'));
      }
    } else {
      strList.appendChild(makeEmptyRow(t('video.noConfig')));
    }
  }

  // 2) Bitstream Screens (.BS) — Auto-decoded lazily & shares the 2D Image Lightbox
  const hasBsApi = Boolean(session && typeof session.listBsScreens === 'function');
  const bsMagic = uiCfg?.bs_magic || '';
  const bsVer = uiCfg?.bs_version;
  if (hasBsApi) {
    const screens = (await bgSession.listBsScreens()) || [];
    bsMeta.textContent = `${screens.length} · ${t('video.readyModule')}`;
    if (!screens.length) {
      bsList.appendChild(makeEmptyRow(t('video.noConfig')));
    } else {
      const bsToolbar = document.createElement('div');
      bsToolbar.className = 'bs-toolbar';
      const bsExportBtn = document.createElement('button');
      bsExportBtn.type = 'button';
      bsExportBtn.className = 'btn compact';
      bsExportBtn.innerHTML = `<svg class="ic"><use href="#i-download"/></svg><span>${t('video.exportBsZip')}</span>`;
      const bsCancelBtn = document.createElement('button');
      bsCancelBtn.type = 'button';
      bsCancelBtn.className = 'icon-btn';
      bsCancelBtn.title = t('video.cancelExport');
      bsCancelBtn.setAttribute('aria-label', t('video.cancelExport'));
      bsCancelBtn.innerHTML = '<svg class="ic"><use href="#i-x"/></svg>';
      bsCancelBtn.hidden = true;
      const bsExportStatus = document.createElement('span');
      bsExportStatus.className = 'tree-meta';
      bsToolbar.append(bsExportBtn, bsCancelBtn, bsExportStatus);
      bsList.appendChild(bsToolbar);
      let bsAbortController = null;
      bsCancelBtn.addEventListener('click', () => bsAbortController?.abort());
      cleanups.push(() => {
        bsAbortController?.abort();
        bsAbortController = null;
      });

      const grid = document.createElement('div');
      grid.className = 'img-grid bs-grid';
      const decodedList = new Array(screens.length).fill(null);
      const bsCandidates = Array.isArray(uiCfg?.bs_candidates) && uiCfg.bs_candidates.length
        ? uiCfg.bs_candidates
        : undefined;

      const decodeBsData = async (s) => {
        if (workerPool?.active && s?._bytes?.length) {
          try {
            const dec = await workerPool.decodeMdecBs(s._bytes, { candidates: bsCandidates });
            if (dec?.canvas) return dec;
          } catch { /* fall back to session decoder */ }
        }
        return bgSession.decodeBsScreen(s);
      };

      const decodeCard = async (card, s, idx, media, sub) => {
        if (card.dataset.decoded === '1' || card.dataset.decoding === '1') return card._item;
        card.dataset.decoding = '1';
        try {
          const res = await decodeBsData(s);
          if (res?.canvas && card.isConnected) {
            media.innerHTML = '';
            media.classList.remove('bs-placeholder');
            media.appendChild(res.canvas);
            const item = {
              name: s.name || s.path || 'screen.bs',
              meta: `${res.width || res.canvas.width}×${res.height || res.canvas.height} · BS v${res.version || 2} q=${res.qscale || s.qscale || '?'}`,
              canvas: res.canvas,
            };
            card._item = item;
            decodedList[idx] = item;
            card.dataset.decoded = '1';
            sub.textContent = item.meta;
            return item;
          }
        } catch (err) {
          sub.textContent = err.message || 'error';
        } finally {
          delete card.dataset.decoding;
        }
        return null;
      };

      bsExportBtn.addEventListener('click', async () => {
        if (bsExportBtn.disabled) return;
        bsExportBtn.disabled = true;
        bsAbortController = new AbortController();
        bsCancelBtn.hidden = false;
        const bsStartedAt = performance.now();
        try {
          await exportBsScreensToZip(
            screens,
            (s, i) => (decodedList[i]?.canvas ? decodedList[i] : decodeBsData(s)),
            'ui_screens_bs.zip',
            (done, tot) => {
              const eta = done > 1 && tot > done && (performance.now() - bsStartedAt) > 800
                ? ` · ~${Math.max(1, Math.round((((performance.now() - bsStartedAt) / 1000) / done) * (tot - done)))}s`
                : '';
              bsExportStatus.textContent = `${t('video.exporting')} ${done}/${tot}${eta}`;
            },
            { signal: bsAbortController.signal }
          );
          bsExportStatus.textContent = t('video.exportDone');
        } catch (err) {
          bsExportStatus.textContent = err?.name === 'AbortError'
            ? t('video.exportCancelled')
            : (err?.message || t('video.exportError'));
        } finally {
          bsAbortController = null;
          bsCancelBtn.hidden = true;
          bsExportBtn.disabled = false;
          setTimeout(() => { if (!bsExportBtn.disabled) bsExportStatus.textContent = ''; }, 2400);
        }
      });

      const cards = [];
      screens.forEach((s, idx) => {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'img-card';
        const cap = document.createElement('div');
        cap.className = 'cap';
        cap.textContent = s.name || s.path || 'screen.bs';
        const sub = document.createElement('div');
        sub.className = 'sub';
        sub.textContent = s.meta || `${bsMagic || '.BS'}`;
        const media = document.createElement('div');
        media.className = 'img-card-media bs-placeholder';
        media.innerHTML = '<div class="asset-preview-placeholder kind-ui"><svg class="ic"><use href="#i-image"/></svg></div>';
        card.append(media, cap, sub);

        if (typeof session.decodeBsScreen === 'function') {
          card.addEventListener('click', async () => {
            let item = card._item;
            if (!item) item = await decodeCard(card, s, idx, media, sub);
            if (typeof onSelectMedia === 'function') {
              onSelectMedia([
                ['Type', 'Bitstream Screen (.BS)'],
                ['Name', s.name || s.path || 'screen.bs'],
                ['Format', item?.meta || s.meta || bsMagic || '.BS'],
              ]);
            }
            if (item && typeof onInspectImage === 'function') {
              const activeFsStage = document.getElementById('video-media-stage');
              if (activeFsStage?.classList.contains('is-fullscreen-layout') || document.fullscreenElement === activeFsStage) {
                if (document.fullscreenElement === activeFsStage && document.exitFullscreen) {
                  try { await document.exitFullscreen(); } catch { /* ignore */ }
                }
                const fsExitBtn = activeFsStage?.querySelector('.video-deck-tools button[aria-pressed="true"][aria-label]');
                if (fsExitBtn && activeFsStage.classList.contains('is-fullscreen-layout')) {
                  fsExitBtn.click();
                }
              }
              const readyList = decodedList.filter(Boolean);
              onInspectImage(item, { list: readyList, index: Math.max(0, readyList.indexOf(item)) });
            }
          });
          cards.push({ card, s, idx, media, sub });
        }
        grid.appendChild(card);
      });
      bsList.appendChild(grid);

      if (cards.length && typeof IntersectionObserver === 'function') {
        const map = new Map(cards.map((c) => [c.card, c]));
        const bsQueue = [];
        let bsRunning = false;
        let obs = null;
        const pumpBsQueue = () => {
          if (bsRunning || bsCancelled || !bsQueue.length) return;
          bsRunning = true;
          const step = async () => {
            if (bsCancelled || !bsQueue.length) {
              bsRunning = false;
              cancelBsIdle = null;
              return;
            }
            let job = null;
            while (bsQueue.length) {
              const cand = bsQueue.shift();
              if (!cand.done && cand.inView && cand.card.isConnected) {
                job = cand;
                break;
              }
            }
            if (!job) {
              bsRunning = false;
              cancelBsIdle = null;
              return;
            }
            const res = await decodeCard(job.card, job.s, job.idx, job.media, job.sub);
            if (res && job.card.dataset.decoded === '1') {
              job.done = true;
              obs?.unobserve(job.card);
              map.delete(job.card);
            }
            if (!bsCancelled && bsQueue.length) {
              cancelBsIdle = scheduleIdle(step, 120);
            } else {
              bsRunning = false;
              cancelBsIdle = null;
            }
          };
          cancelBsIdle = scheduleIdle(step, 90);
        };
        obs = new IntersectionObserver((entries) => {
          if (bsCancelled) return;
          for (const entry of entries) {
            const job = map.get(entry.target);
            if (!job || job.done) continue;
            if (!entry.isIntersecting) {
              job.inView = false;
              const idx = bsQueue.indexOf(job);
              if (idx >= 0) bsQueue.splice(idx, 1);
              continue;
            }
            job.inView = true;
            const existingIdx = bsQueue.indexOf(job);
            if (existingIdx > 0) bsQueue.splice(existingIdx, 1);
            if (existingIdx !== 0) bsQueue.unshift(job);
            pumpBsQueue();
          }
        }, { rootMargin: '80px' });
        bsList._bsObs = obs;
        cards.forEach((c) => obs.observe(c.card));
      } else {
        // Fallback: decode sequentially with idle yield when IntersectionObserver is unavailable.
        for (const job of cards) {
          if (bsCancelled) break;
          await decodeCard(job.card, job.s, job.idx, job.media, job.sub);
          await new Promise((resolve) => scheduleIdle(resolve, 100));
        }
      }
    }
  } else if (bsMagic) {
    bsMeta.textContent = `${bsMagic}${bsVer !== undefined ? ` v${bsVer}` : ''} · ${t('video.pendingModule')}`;
    bsList.appendChild(makeNoteRow(t('video.pendingBsNote')));
    bsList.appendChild(makeDeclarativeRow(`magic ${bsMagic}${bsVer !== undefined ? ` · version ${bsVer}` : ''}`, 'BS'));
    if (Array.isArray(uiCfg?.embedded_tims)) {
      for (const emb of uiCfg.embedded_tims) {
        if (!emb?.path) continue;
        const label = emb.name || emb.path;
        bsList.appendChild(makeDeclarativeRow(`${label} @ ${emb.offset ?? '—'}`, 'TIM'));
      }
    }
  } else {
    bsMeta.textContent = '0';
    bsList.appendChild(makeEmptyRow(t('video.noConfig')));
  }

  // 3) Demo Input Recordings — Auto-loaded with active-button jump controls
  const hasDemoApi = Boolean(session && (typeof session.loadDemoInput === 'function' || typeof session.listDemoInputs === 'function'));
  const demoCfg = uiCfg?.demo_input || null;
  if (hasDemoApi && typeof session.loadDemoInput === 'function') {
    const entries = typeof bgSession.listDemoInputs === 'function'
      ? (await bgSession.listDemoInputs()) || []
      : (demoCfg?.path ? [{ path: demoCfg.path, name: demoCfg.path }] : []);
    demoMeta.textContent = `${entries.length} · ${t('video.readyModule')}`;
    if (!entries.length) {
      demoList.appendChild(makeEmptyRow(t('video.noConfig')));
    } else {
      for (const entry of entries) {
        const row = document.createElement('div');
        row.className = 'video-row';
        row.dataset.demoName = entry.name || entry.path || '';
        const head = document.createElement('div');
        head.className = 'video-row-head';
        const info = document.createElement('div');
        info.className = 'video-row-info';
        const title = document.createElement('span');
        title.className = 'video-row-title';
        title.textContent = entry.name || entry.path || 'DEMO';
        const meta = document.createElement('span');
        meta.className = 'tree-meta';
        meta.textContent = demoCfg?.frame_bytes ? `${demoCfg.frame_bytes} B/frame` : 'Demo';
        info.append(title, meta);
        head.appendChild(info);
        head.addEventListener('click', () => {
          if (typeof onSelectMedia === 'function') {
            onSelectMedia([
              ['Type', 'Demo Input'],
              ['Name', entry.name || entry.path || 'DEMO'],
              ['Details', meta.textContent || 'Demo'],
            ]);
          }
        });

        const viewer = document.createElement('div');
        viewer.className = 'demo-viewer';
        row.append(head, viewer);
        demoList.appendChild(row);

        try {
          const frameBytes = entry.frameBytes ?? entry.frame_bytes ?? demoCfg?.frame_bytes ?? 6;
          let frames = [];
          let demoObj = null;
          let formatButtons = null;
          if (workerPool?.active && typeof bgSession.readResource === 'function' && entry.path) {
            try {
              const rawBytes = await bgSession.readResource(entry.path);
              if (rawBytes?.length) {
                frames = await workerPool.parseDemoBytes(rawBytes, frameBytes);
                demoObj = {
                  path: entry.path,
                  name: entry.name || entry.path,
                  frameBytes,
                  frameCount: frames.length,
                  trailingBytes: rawBytes.length - frames.length * frameBytes,
                  frames,
                };
                formatButtons = bgSession?.formatButtons || formatGenericButtonMask;
              }
            } catch { /* fall back to session parser */ }
          }
          if (!demoObj) {
            const loaded = await bgSession.loadDemoInput(entry);
            frames = Array.isArray(loaded?.frames) ? loaded.frames : [];
            if (!frames.length && loaded?.rawBytes && workerPool) {
              frames = await workerPool.parseDemoBytes(loaded.rawBytes, frameBytes);
            }
            demoObj = { ...loaded, frameBytes, frames };
            formatButtons = loaded?.formatButtons || bgSession?.formatButtons || formatGenericButtonMask;
          }
          const activeCount = frames.filter((f) => (f?.buttons || 0) !== 0).length;
          meta.textContent = `${frameBytes} B/frame · ${frames.length} f · ${activeCount} active`;
          const regionKey = session?.summary?.region;
          const regionHz = Number(regionKey ? config?.regions?.[regionKey]?.refresh_rate_hz : NaN);
          const cfgDemoHz = Number(entry?.rate_hz ?? entry?.rateHz ?? demoCfg?.rate_hz ?? demoCfg?.rateHz);
          const defaultSeqHz = Number.isFinite(cfgDemoHz) && cfgDemoHz > 0
            ? cfgDemoHz
            : (Number.isFinite(regionHz) && regionHz > 0 ? regionHz : 60);
          renderDemoTimeline(viewer, demoObj, t, formatButtons, defaultSeqHz);
        } catch (err) {
          viewer.appendChild(makeEmptyRow(err.message || 'error'));
        }
      }
    }
  } else if (demoCfg?.path) {
    demoMeta.textContent = `1 · ${t('video.pendingModule')}`;
    demoList.appendChild(makeNoteRow(t('video.pendingDemoNote')));
    const fieldsText = Array.isArray(demoCfg.fields) ? demoCfg.fields.join(', ') : '';
    demoList.appendChild(makeDeclarativeRow(demoCfg.path, `${demoCfg.frame_bytes ?? '?'} B/frame`));
    if (fieldsText) {
      demoList.appendChild(makeDeclarativeRow(fieldsText, 'struct'));
    }
  } else {
    demoMeta.textContent = '0';
    demoList.appendChild(makeEmptyRow(t('video.noConfig')));
  }
}

function formatGenericButtonMask(mask) {
  const m = Number(mask) >>> 0;
  if (!m) return [];
  return [`0x${m.toString(16).toUpperCase().padStart(4, '0')}`];
}

function renderDemoTimeline(container, demo, t, formatButtons, defaultRateHz = 60) {
  if (typeof container._stopDemoSeq === 'function') {
    container._stopDemoSeq();
    container._stopDemoSeq = null;
  }
  container.innerHTML = '';
  const frames = Array.isArray(demo) ? demo : (Array.isArray(demo?.frames) ? demo.frames : []);
  if (!frames.length) {
    container.appendChild(makeEmptyRow('0 frames'));
    return;
  }
  const activeIndices = [];
  for (let i = 0; i < frames.length; i++) {
    if ((frames[i]?.buttons || 0) !== 0) activeIndices.push(i);
  }

  const wrap = document.createElement('div');
  wrap.className = 'demo-controls';

  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = '0';
  slider.max = String(frames.length - 1);
  slider.value = String(activeIndices[0] ?? 0);

  const readoutRow = document.createElement('div');
  readoutRow.className = 'demo-readout-row';
  const readout = document.createElement('span');
  readout.className = 'demo-readout';
  const tags = document.createElement('div');
  tags.className = 'demo-btn-tags';
  readoutRow.append(readout, tags);

  const toolbar = document.createElement('div');
  toolbar.className = 'demo-toolbar';

  let seqRaf = 0;
  let seqPlaying = false;
  const resolvedDefaultHz = Number.isFinite(Number(defaultRateHz)) && Number(defaultRateHz) > 0
    ? Number(defaultRateHz)
    : 60;
  let seqHz = resolvedDefaultHz;

  const stopSeq = () => {
    if (seqRaf) {
      cancelAnimationFrame(seqRaf);
      seqRaf = 0;
    }
    seqPlaying = false;
    playSeqBtn.textContent = t('video.play');
  };

  const playSeqBtn = document.createElement('button');
  playSeqBtn.type = 'button';
  playSeqBtn.className = 'btn primary compact';
  playSeqBtn.textContent = t('video.play');

  const restartSeqBtn = document.createElement('button');
  restartSeqBtn.type = 'button';
  restartSeqBtn.className = 'btn compact';
  restartSeqBtn.textContent = t('video.restart') || 'Restart';

  const rateSel = document.createElement('select');
  rateSel.className = 'select compact';
  rateSel.setAttribute('aria-label', 'Rate Hz');
  const rateOptions = [];
  if (Math.abs(resolvedDefaultHz - 59.94) < 0.05) {
    rateOptions.push([String(resolvedDefaultHz), `${resolvedDefaultHz} Hz NTSC`]);
  }
  rateOptions.push(['60', '60 Hz NTSC'], ['50', '50 Hz PAL'], ['30', '30 Hz']);
  if (!rateOptions.some(([v]) => Math.abs(Number(v) - resolvedDefaultHz) < 0.05)) {
    rateOptions.unshift([String(resolvedDefaultHz), `${resolvedDefaultHz} Hz (config)`]);
  }
  for (const [hzVal, hzLbl] of rateOptions) {
    const opt = document.createElement('option');
    opt.value = hzVal;
    opt.textContent = hzLbl;
    if (Math.abs(Number(hzVal) - resolvedDefaultHz) < 0.05) opt.selected = true;
    rateSel.appendChild(opt);
  }

  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = 'btn compact';
  prevBtn.textContent = 'Prev input';
  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'btn compact';
  nextBtn.textContent = 'Next input';
  prevBtn.disabled = activeIndices.length === 0;
  nextBtn.disabled = activeIndices.length === 0;

  const exportGroup = document.createElement('div');
  exportGroup.className = 'demo-export-group';
  const stem = String((!Array.isArray(demo) && (demo?.name || demo?.path)) || 'demo_input')
    .split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
  const demoPayload = Array.isArray(demo) ? { frames } : demo;
  const jsonBtn = document.createElement('button');
  jsonBtn.type = 'button';
  jsonBtn.className = 'btn compact';
  jsonBtn.textContent = t('video.exportJson');
  jsonBtn.addEventListener('click', () => exportDemoInputToJson(demoPayload, formatButtons, `${stem}.json`));
  const txtBtn = document.createElement('button');
  txtBtn.type = 'button';
  txtBtn.className = 'btn compact';
  txtBtn.textContent = t('video.exportTxt');
  txtBtn.addEventListener('click', () => exportDemoInputToTxt(demoPayload, formatButtons, `${stem}.txt`));
  exportGroup.append(jsonBtn, txtBtn);

  toolbar.append(playSeqBtn, restartSeqBtn, rateSel, prevBtn, nextBtn, exportGroup);

  let currentDemoIdx = activeIndices[0] ?? 0;
  let lastReadoutText = '';
  let lastTagMaskKey = null;

  const update = (idx) => {
    const clamped = Math.max(0, Math.min(frames.length - 1, idx | 0));
    currentDemoIdx = clamped;
    const clampedStr = String(clamped);
    if (slider.value !== clampedStr) slider.value = clampedStr;
    const f = frames[clamped] || {};
    const btns = f.buttons !== undefined ? `0x${Number(f.buttons).toString(16).toUpperCase().padStart(4, '0')}` : '—';
    const sec = (clamped / seqHz).toFixed(2);
    const nextReadout = `${t('video.frame')} ${clamped} / ${frames.length - 1} (${sec}s) · btn ${btns} · L(${f.lx ?? '—'}, ${f.ly ?? '—'}) · R(${f.rx ?? '—'}, ${f.ry ?? '—'})`;
    if (lastReadoutText !== nextReadout) {
      lastReadoutText = nextReadout;
      readout.textContent = nextReadout;
    }
    const maskKey = f.buttons === undefined ? '__undef__' : String(Number(f.buttons));
    if (lastTagMaskKey !== maskKey) {
      lastTagMaskKey = maskKey;
      const names = typeof formatButtons === 'function' ? formatButtons(f.buttons) : [];
      if (names.length) {
        const frag = document.createDocumentFragment();
        for (const n of names) {
          const chip = document.createElement('span');
          chip.className = 'demo-btn-tag';
          chip.textContent = n;
          frag.appendChild(chip);
        }
        tags.replaceChildren(frag);
      } else {
        const idle = document.createElement('span');
        idle.className = 'tree-meta';
        idle.textContent = 'IDLE';
        tags.replaceChildren(idle);
      }
    }
  };

  const startSeq = () => {
    stopSeq();
    seqPlaying = true;
    playSeqBtn.textContent = t('video.pause');
    const stepMs = 1000 / Math.max(1, seqHz);
    let lastTs = performance.now();
    let accMs = 0;
    const step = (now) => {
      if (!seqPlaying || !document.body.contains(container)) {
        stopSeq();
        return;
      }
      if (document.hidden) {
        lastTs = now;
        seqRaf = requestAnimationFrame(step);
        return;
      }
      const dtMs = Math.min(250, Math.max(0, now - lastTs));
      lastTs = now;
      accMs += dtMs;
      const advance = Math.floor(accMs / stepMs);
      if (advance > 0) {
        accMs -= advance * stepMs;
        const next = currentDemoIdx + advance;
        if (next >= frames.length) {
          update(frames.length - 1);
          stopSeq();
          return;
        }
        update(next);
      }
      seqRaf = requestAnimationFrame(step);
    };
    seqRaf = requestAnimationFrame(step);
  };

  container._stopDemoSeq = stopSeq;

  playSeqBtn.addEventListener('click', () => {
    if (seqPlaying) stopSeq();
    else startSeq();
  });
  restartSeqBtn.addEventListener('click', () => {
    update(0);
    if (seqPlaying) startSeq();
  });
  rateSel.addEventListener('change', (e) => {
    const nextHz = Number(e.target.value);
    seqHz = Number.isFinite(nextHz) && nextHz > 0 ? nextHz : resolvedDefaultHz;
    if (seqPlaying) startSeq();
    else update(currentDemoIdx);
  });

  prevBtn.addEventListener('click', () => {
    stopSeq();
    const cur = Number(slider.value) || 0;
    const prev = [...activeIndices].reverse().find((i) => i < cur);
    if (prev !== undefined) update(prev);
  });
  nextBtn.addEventListener('click', () => {
    stopSeq();
    const cur = Number(slider.value) || 0;
    const next = activeIndices.find((i) => i > cur);
    if (next !== undefined) update(next);
  });
  slider.addEventListener('input', () => {
    stopSeq();
    update(Number(slider.value) || 0);
  });

  update(activeIndices[0] ?? 0);
  wrap.append(slider, readoutRow, toolbar);
  container.appendChild(wrap);
}

function makeNoteRow(text) {
  const div = document.createElement('div');
  div.className = 'compat-note';
  div.textContent = text;
  return div;
}

function makeDeclarativeRow(label, metaText) {
  const row = document.createElement('div');
  row.className = 'video-row declarative';
  const title = document.createElement('span');
  title.className = 'video-row-title mono';
  title.textContent = label;
  const meta = document.createElement('span');
  meta.className = 'tree-meta';
  meta.textContent = metaText;
  row.append(title, meta);
  return row;
}

function makeEmptyRow(text) {
  const div = document.createElement('div');
  div.className = 'empty-state-inline';
  div.textContent = text;
  return div;
}
