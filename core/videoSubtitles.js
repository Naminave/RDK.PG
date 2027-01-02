/**
 * Experimental client-side video subtitle transcription & translation helper for RDK.PG.
 * - Zero static dependencies and zero repo package bloat: loads optional engines dynamically
 *   from HTTPS ESM CDNs (safe for zero-build ESM & GitHub Pages).
 * - Heavy ONNX models (Whisper / Moonshine ASR, Opus-MT, NLLB-200) run inside `subtitleWorker.js`
 *   using progressive speech-window streaming so the main UI thread never freezes.
 * - Bergamot WASM runs inside a same-origin Blob Worker shim with fixed GCS model URLs
 *   and strict timeouts so it works in both Firefox and Chromium without hanging.
 * - Supports 5 selectable translation backends (with honest runtime availability detection):
 *     1. native-translator   (Browser window.Translator / self.ai.translator — Chromium 138+; not exposed in Firefox)
 *     2. bergamot            (@browsermt/bergamot-translator — Firefox Translations WASM engine)
 *     3. opus-mt-en-es       (Xenova/opus-mt-en-es q8 via worker)
 *     4. opus-mt-en-romance  (Xenova/opus-mt-en-ROMANCE q8 via worker)
 *     5. nllb-200-600m       (Xenova/nllb-200-distilled-600M q8 via worker)
 * - Supports 4 lightweight browser ASR engines:
 *     1. tinyasr             (Telegram TinyASR WASM ~35 MB INT4 + Silero VAD + timestamps)
 *     2. whisper-base.en     (Xenova/whisper-base.en q8 — balanced accuracy + timestamps)
 *     3. moonshine-base      (onnx-community/moonshine-base-ONNX q8 — fast live windowing)
 *     4. whisper-tiny.en     (Xenova/whisper-tiny.en q8 — smallest Whisper)
 * - Note: OCR for burned-in PSX text is intentionally left on the roadmap.
 */

const TRANSFORMERS_CDN_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.2/+esm';
const BERGAMOT_PKG_BASE = 'https://cdn.jsdelivr.net/npm/@browsermt/bergamot-translator@0.4.9';
const BERGAMOT_CDN_URL = `${BERGAMOT_PKG_BASE}/translator.js`;
const BERGAMOT_WORKER_URL = `${BERGAMOT_PKG_BASE}/worker/translator-worker.js`;
const BERGAMOT_MODEL_BASE = 'https://storage.googleapis.com/bergamot-models-sandbox/0.3.3';
const BERGAMOT_REGISTRY_URL = `${BERGAMOT_MODEL_BASE}/registry.json`;

export const ASR_MODELS = [
  {
    id: 'tinyasr',
    label: 'TinyASR (Telegram)',
    shortLabel: 'TinyASR',
    approxSize: '~35 MB',
  },
  {
    id: 'whisper-base.en',
    label: 'Whisper Base (q8)',
    shortLabel: 'Whisper Base',
    approxSize: '~77 MB',
  },
  {
    id: 'moonshine-base',
    label: 'Moonshine Base (Live fast)',
    shortLabel: 'Moonshine',
    approxSize: '~65 MB',
  },
  {
    id: 'whisper-tiny.en',
    label: 'Whisper Tiny (q8)',
    shortLabel: 'Whisper Tiny',
    approxSize: '~40 MB',
  },
];

export const SUBTITLE_ENGINES = [
  {
    id: 'native-translator',
    label: 'Browser Translator (Native)',
    shortLabel: 'Native',
    approxSize: '0 MB',
    kind: 'native',
  },
  {
    id: 'bergamot',
    label: 'Bergamot WASM (Firefox engine)',
    shortLabel: 'Bergamot',
    approxSize: '~25 MB',
    kind: 'wasm',
  },
  {
    id: 'opus-mt-en-es',
    label: 'Opus-MT EN→ES (q8)',
    shortLabel: 'Opus ES',
    approxSize: '~114 MB',
    kind: 'onnx',
  },
  {
    id: 'opus-mt-en-romance',
    label: 'Opus-MT EN→ROMANCE (q8)',
    shortLabel: 'Opus ROM',
    approxSize: '~114 MB',
    kind: 'onnx',
  },
  {
    id: 'nllb-200-600m',
    label: 'NLLB-200 Multilingual (q8)',
    shortLabel: 'NLLB-200',
    approxSize: '~300 MB',
    kind: 'onnx',
  },
];

let transformersPromise = null;
let asrPipelinePromise = null;
let bergamotInstancePromise = null;
const opusPipelinePromises = new Map();
const nativeTranslatorCache = new Map();

let subWorker = null;
let subWorkerSeq = 0;
const subWorkerPending = new Map();

function normalizeLangCode(lang = 'es') {
  const clean = String(lang || 'es').trim().toLowerCase();
  if (clean.startsWith('pt')) return 'pt';
  if (clean.startsWith('en')) return 'en';
  if (clean.startsWith('es')) return 'es';
  return clean.split('-')[0] || 'es';
}

function withTimeout(promise, ms, label = 'Operation timed out') {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function resetSubtitleWorker(reason = 'Worker reset') {
  if (subWorker) {
    try { subWorker.terminate(); } catch { /* ignore */ }
    subWorker = null;
  }
  for (const [, entry] of subWorkerPending) {
    entry.reject(new Error(reason));
  }
  subWorkerPending.clear();
}

function getSubtitleWorker() {
  if (typeof Worker === 'undefined') return null;
  if (!subWorker) {
    const workerUrl = new URL('./subtitleWorker.js', import.meta.url);
    subWorker = new Worker(workerUrl, { type: 'module' });
    subWorker.addEventListener('message', (ev) => {
      const msg = ev?.data;
      if (!msg || !msg.id) return;
      const entry = subWorkerPending.get(msg.id);
      if (!entry) return;
      if (msg.type === 'status') {
        entry.onStatus?.(msg.message);
        return;
      }
      if (msg.type === 'chunk-cues') {
        entry.onChunkCues?.(msg.data);
        return;
      }
      subWorkerPending.delete(msg.id);
      if (msg.type === 'error') {
        entry.reject(new Error(msg.message || 'Subtitle worker error'));
      } else {
        entry.resolve(msg.data);
      }
    });
    subWorker.addEventListener('error', (err) => {
      resetSubtitleWorker(err?.message || 'Subtitle worker crashed');
    });
  }
  return subWorker;
}

function callSubtitleWorker(payload, { onStatus = null, onChunkCues = null, signal = null, timeoutMs = 180000 } = {}) {
  const worker = getSubtitleWorker();
  if (!worker) return Promise.reject(new Error('Web Worker unavailable in this environment.'));
  if (signal?.aborted) return Promise.reject(new DOMException('Cancelled', 'AbortError'));
  const id = ++subWorkerSeq;
  return new Promise((resolve, reject) => {
    let abortHandler = null;
    const cleanup = () => {
      if (abortHandler && signal) signal.removeEventListener('abort', abortHandler);
    };
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          if (subWorkerPending.has(id)) {
            subWorkerPending.delete(id);
            cleanup();
            resetSubtitleWorker('Subtitle worker timeout');
            reject(new Error('Subtitle worker timed out.'));
          }
        }, timeoutMs)
      : null;
    subWorkerPending.set(id, {
      onStatus,
      onChunkCues,
      resolve: (data) => {
        if (timer) clearTimeout(timer);
        cleanup();
        resolve(data);
      },
      reject: (err) => {
        if (timer) clearTimeout(timer);
        cleanup();
        reject(err);
      },
    });
    if (signal) {
      abortHandler = () => {
        if (subWorkerPending.has(id)) {
          subWorkerPending.delete(id);
          if (timer) clearTimeout(timer);
          resetSubtitleWorker('Cancelled');
          reject(new DOMException('Cancelled', 'AbortError'));
        }
      };
      signal.addEventListener('abort', abortHandler, { once: true });
    }
    worker.postMessage({ ...payload, id });
  });
}

export function isFirefoxBrowser() {
  if (typeof navigator === 'undefined') return false;
  return /firefox/i.test(String(navigator.userAgent || ''));
}

export function detectNativeTranslatorApi() {
  const g = typeof globalThis !== 'undefined' ? globalThis : null;
  if (!g) return { available: false, api: null, reason: 'no-global' };
  if (typeof g.Translator?.create === 'function') {
    return { available: true, api: g.Translator, mode: 'w3c-translator', reason: '' };
  }
  if (typeof g.ai?.translator?.create === 'function') {
    return { available: true, api: g.ai.translator, mode: 'ai-translator', reason: '' };
  }
  if (isFirefoxBrowser()) {
    return { available: false, api: null, mode: 'none', reason: 'firefox-unexposed' };
  }
  return { available: false, api: null, mode: 'none', reason: 'unsupported' };
}

export function getEngineAvailability(engineId, { sourceLang = 'en', targetLang = 'es' } = {}) {
  const src = normalizeLangCode(sourceLang);
  const tgt = normalizeLangCode(targetLang);
  if (engineId === 'native-translator') {
    const det = detectNativeTranslatorApi();
    if (!det.available) return { available: false, reason: det.reason };
    if (src === tgt) return { available: true, reason: '' };
    return { available: true, reason: '' };
  }
  if (engineId === 'bergamot' || engineId === 'opus-mt-en-es' || engineId === 'opus-mt-en-romance' || engineId === 'nllb-200-600m') {
    if (src !== 'en') return { available: false, reason: 'en-source-only' };
    if (engineId === 'opus-mt-en-es' && tgt !== 'es') return { available: false, reason: 'es-target-only' };
    return { available: true, reason: '' };
  }
  return { available: false, reason: 'unknown-engine' };
}

export function formatSubtitleTimeMs(ms, sep = ',') {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const h = Math.floor(safe / 3600000);
  const m = Math.floor((safe % 3600000) / 60000);
  const s = Math.floor((safe % 60000) / 1000);
  const rem = safe % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${sep}${String(rem).padStart(3, '0')}`;
}

export function applyGlossaryTerms(text, glossary = null) {
  let out = String(text || '');
  if (!glossary || typeof glossary !== 'object') return { text: out, applied: [] };
  const applied = [];
  const entries = Object.entries(glossary)
    .filter(([k, v]) => k && typeof v === 'string')
    .sort((a, b) => b[0].length - a[0].length);
  for (const [src, replacement] of entries) {
    const escaped = src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(escaped, 'gi');
    if (re.test(out)) {
      out = out.replace(re, replacement);
      applied.push(src);
    }
  }
  return { text: out, applied };
}

function getCueDisplayText(cue, lang = '') {
  if (lang && cue?.translations && typeof cue.translations === 'object') {
    const entry = cue.translations[lang];
    if (typeof entry === 'string' && entry.trim()) return entry.trim();
    if (entry && typeof entry.text === 'string' && entry.text.trim()) return entry.text.trim();
  }
  return String(cue?.text || '').trim();
}

export function cuesToSrt(cues = [], { lang = '', includeSpeaker = true } = {}) {
  const blocks = [];
  let cursorMs = 0;
  let num = 1;
  for (const cue of (Array.isArray(cues) ? cues : [])) {
    const body = getCueDisplayText(cue, lang);
    if (!body) continue;
    const startMs = Number.isFinite(Number(cue.startMs)) ? Math.max(0, Math.round(Number(cue.startMs))) : cursorMs;
    const endMs = Number.isFinite(Number(cue.endMs))
      ? Math.max(startMs + 250, Math.round(Number(cue.endMs)))
      : startMs + 2500;
    cursorMs = endMs;
    const line = includeSpeaker && cue.speaker ? `[${cue.speaker}] ${body}` : body;
    blocks.push(`${num++}\n${formatSubtitleTimeMs(startMs, ',')} --> ${formatSubtitleTimeMs(endMs, ',')}\n${line}`);
  }
  return blocks.join('\n\n') + (blocks.length ? '\n' : '');
}

export function cuesToVtt(cues = [], { lang = '', includeSpeaker = true } = {}) {
  const blocks = ['WEBVTT'];
  let cursorMs = 0;
  for (const cue of (Array.isArray(cues) ? cues : [])) {
    const body = getCueDisplayText(cue, lang);
    if (!body) continue;
    const startMs = Number.isFinite(Number(cue.startMs)) ? Math.max(0, Math.round(Number(cue.startMs))) : cursorMs;
    const endMs = Number.isFinite(Number(cue.endMs))
      ? Math.max(startMs + 250, Math.round(Number(cue.endMs)))
      : startMs + 2500;
    cursorMs = endMs;
    const line = includeSpeaker && cue.speaker ? `<v ${cue.speaker}>${body}` : body;
    blocks.push(`${formatSubtitleTimeMs(startMs, '.')} --> ${formatSubtitleTimeMs(endMs, '.')}\n${line}`);
  }
  return blocks.join('\n\n') + '\n';
}

export function cuesToPlotTranscriptDB(cues = [], {
  projectTitle = 'RDK.PG Video',
  boardId = '',
  boardTitle = '',
  videoRef = '',
  sourceLang = 'en',
  glossary = null,
  suiteOrigin = 'RDK.PG',
} = {}) {
  const safeId = (boardId || videoRef || 'video').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'video';
  const transcripts = (Array.isArray(cues) ? cues : []).map((cue, idx) => {
    const startMs = Math.max(0, Math.round(Number(cue.startMs) || 0));
    const endMs = Math.max(startMs + 250, Math.round(Number(cue.endMs) || (startMs + 2500)));
    const unit = {
      id: String(cue.id || `${safeId}-cue-${idx}`),
      orderIndex: idx,
      text: String(cue.text || '').trim(),
      isMarkdownStandard: true,
      timecode: `${formatSubtitleTimeMs(startMs, '.')} --> ${formatSubtitleTimeMs(endMs, '.')}`,
      startMs,
      endMs,
      sourceLang,
      source: cue.source || 'asr',
    };
    if (cue.speaker) unit.speaker = cue.speaker;
    if (cue.tone) unit.tone = cue.tone;
    if (Number.isFinite(Number(cue.confidence))) unit.confidence = Math.max(0, Math.min(1, Number(cue.confidence)));
    if (cue.translations && typeof cue.translations === 'object') unit.translations = cue.translations;
    if (cue.narrativeContext) unit.narrativeContext = cue.narrativeContext;
    return unit;
  });
  const payload = {
    formatVersion: '1.0',
    suiteOrigin,
    exportedAt: new Date().toISOString(),
    projectTitle,
    author: '',
    boardId: safeId,
    boardTitle: boardTitle || videoRef || safeId,
    sequenceNumber: 1,
    videoRef: videoRef || '',
    sourceLang,
    transcripts,
  };
  if (glossary && typeof glossary === 'object' && Object.keys(glossary).length) {
    payload.glossary = glossary;
  }
  return payload;
}

export function findActiveCue(cues = [], timeMs = 0) {
  if (!Array.isArray(cues) || !cues.length) return null;
  const t = Math.max(0, Number(timeMs) || 0);
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (t >= (c.startMs || 0) && t <= (c.endMs || 0)) return c;
  }
  return null;
}

/**
 * Split 16 kHz mono PCM into focused speech windows (default 8s), skipping dead-air blocks
 * and prioritizing windows starting at `prioritySec` for near-instant live subtitle playback.
 */
export function computeSpeechWindows(pcm, {
  sampleRate = 16000,
  windowSec = 8,
  overlapSec = 0.75,
  prioritySec = 0,
  minRms = 0.0022,
} = {}) {
  if (!pcm?.length) return [];
  const winLen = Math.max(sampleRate * 2, Math.round(windowSec * sampleRate));
  const stepLen = Math.max(sampleRate, Math.round((windowSec - overlapSec) * sampleRate));
  const windows = [];
  for (let start = 0; start < pcm.length; start += stepLen) {
    const end = Math.min(pcm.length, start + winLen);
    if (end - start < sampleRate * 0.4) break;
    let sumSq = 0;
    const step = 4;
    let count = 0;
    for (let i = start; i < end; i += step) {
      const s = pcm[i];
      sumSq += s * s;
      count += 1;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, count));
    if (rms >= minRms) {
      windows.push({
        index: windows.length,
        startSample: start,
        endSample: end,
        startSec: start / sampleRate,
        endSec: end / sampleRate,
        rms,
      });
    }
    if (end >= pcm.length) break;
  }
  if (!windows.length) {
    windows.push({
      index: 0,
      startSample: 0,
      endSample: pcm.length,
      startSec: 0,
      endSec: pcm.length / sampleRate,
      rms: 0,
    });
  }
  const pSec = Math.max(0, Number(prioritySec) || 0);
  const pivotIdx = windows.findIndex((w) => w.endSec > pSec);
  if (pivotIdx <= 0) return windows;
  return [...windows.slice(pivotIdx), ...windows.slice(0, pivotIdx)];
}

async function decodeBlobTo16kMono(audioBlob) {
  const arr = await audioBlob.arrayBuffer();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const tempCtx = new AudioCtx();
  let decoded;
  try {
    decoded = await tempCtx.decodeAudioData(arr.slice(0));
  } finally {
    tempCtx.close().catch(() => {});
  }
  const targetRate = 16000;
  const targetLen = Math.max(1, Math.ceil(decoded.duration * targetRate));
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (OfflineCtx && decoded.sampleRate !== targetRate) {
    const off = new OfflineCtx(1, targetLen, targetRate);
    const src = off.createBufferSource();
    src.buffer = decoded;
    src.connect(off.destination);
    src.start(0);
    const rendered = await off.startRendering();
    return rendered.getChannelData(0);
  }
  return decoded.getChannelData(0);
}

async function loadTransformers(onStatus) {
  if (!transformersPromise) {
    onStatus?.('Loading Transformers.js…');
    transformersPromise = import(/* @vite-ignore */ TRANSFORMERS_CDN_URL).then((mod) => {
      if (mod?.env) {
        mod.env.allowLocalModels = false;
        mod.env.useBrowserCache = true;
      }
      return mod;
    }).catch((err) => {
      transformersPromise = null;
      throw err;
    });
  }
  return transformersPromise;
}

async function getAsrPipeline(onStatus) {
  if (!asrPipelinePromise) {
    asrPipelinePromise = (async () => {
      const { pipeline } = await loadTransformers(onStatus);
      onStatus?.('Loading Whisper base.en (q8)…');
      return pipeline('automatic-speech-recognition', 'Xenova/whisper-base.en', {
        dtype: 'q8',
        progress_callback: (p) => {
          if (p?.status === 'progress' && Number.isFinite(p.progress)) {
            onStatus?.(`Whisper ${Math.round(p.progress)}%`);
          }
        },
      });
    })().catch((err) => {
      asrPipelinePromise = null;
      throw err;
    });
  }
  return asrPipelinePromise;
}

/**
 * Legacy helper preserved for compatibility; prefers Web Worker when available.
 */
export async function transcribeAudioBlob(audioBlob, { onStatus = null, sourceLang = 'en', asrModelId = 'whisper-base.en' } = {}) {
  if (!audioBlob) throw new Error('No audio track available for transcription.');
  onStatus?.('Decoding audio (16 kHz)…');
  const pcm = await decodeBlobTo16kMono(audioBlob);
  const totalMs = Math.round((pcm.length / 16000) * 1000);

  if (typeof Worker !== 'undefined') {
    const windows = computeSpeechWindows(pcm, { windowSec: 8, overlapSec: 0.75 });
    const allCues = [];
    for (let i = 0; i < windows.length; i++) {
      const w = windows[i];
      const slice = pcm.slice(w.startSample, w.endSample);
      const res = await callSubtitleWorker(
        { type: 'transcribe-window', pcm: slice, startSec: w.startSec, asrModelId, sourceLang },
        { onStatus }
      );
      if (Array.isArray(res?.cues)) {
        for (const c of res.cues) {
          allCues.push({ ...c, id: `cue-${allCues.length}`, translations: {} });
        }
      }
    }
    return mergeOverlappingCues(allCues);
  }

  const asr = await getAsrPipeline(onStatus);
  onStatus?.('Transcribing dialogue…');
  const out = await asr(pcm, {
    chunk_length_s: 12,
    stride_length_s: 2,
    return_timestamps: true,
    condition_on_previous_text: false,
    no_repeat_ngram_size: 3,
  });
  const rawChunks = Array.isArray(out?.chunks) && out.chunks.length
    ? out.chunks
    : [{ timestamp: [0, totalMs / 1000], text: String(out?.text || '').trim() }];

  const cues = [];
  for (let i = 0; i < rawChunks.length; i++) {
    const ch = rawChunks[i];
    const clean = String(ch?.text || '').trim();
    if (!clean || /^(\s*the\s*)+$/i.test(clean)) continue;
    const ts0 = Number(ch?.timestamp?.[0]);
    const ts1 = Number(ch?.timestamp?.[1]);
    const startMs = Number.isFinite(ts0) ? Math.max(0, Math.round(ts0 * 1000)) : (cues.length ? cues[cues.length - 1].endMs : 0);
    const endMs = Number.isFinite(ts1) && ts1 > startMs / 1000
      ? Math.min(totalMs || Math.round(ts1 * 1000), Math.round(ts1 * 1000))
      : Math.min(totalMs || (startMs + 2500), startMs + 2500);
    cues.push({
      id: `cue-${i}`,
      startMs,
      endMs: Math.max(startMs + 400, endMs),
      text: clean,
      sourceLang,
      source: 'asr',
      translations: {},
    });
  }
  return cues;
}

export function mergeOverlappingCues(cues = []) {
  const sorted = [...(Array.isArray(cues) ? cues : [])]
    .filter((c) => c && String(c.text || '').trim())
    .sort((a, b) => (a.startMs || 0) - (b.startMs || 0));
  const merged = [];
  for (const cue of sorted) {
    const prev = merged[merged.length - 1];
    const curNorm = String(cue.text || '').trim().toLowerCase();
    const prevNorm = prev ? String(prev.text || '').trim().toLowerCase() : '';
    if (prev && curNorm === prevNorm && cue.startMs <= (prev.endMs || 0) + 900) {
      prev.endMs = Math.max(prev.endMs || 0, cue.endMs || 0);
      continue;
    }
    if (prev && prevNorm && curNorm.startsWith(prevNorm) && cue.startMs <= (prev.endMs || 0) + 500) {
      merged[merged.length - 1] = {
        ...cue,
        id: prev.id || `cue-${merged.length - 1}`,
        startMs: Math.min(prev.startMs || 0, cue.startMs || 0),
        translations: { ...(prev.translations || {}), ...(cue.translations || {}) },
      };
      continue;
    }
    merged.push({ ...cue, id: `cue-${merged.length}` });
  }
  return merged;
}

async function getNativeTranslator(sourceLang, targetLang, onStatus) {
  const src = normalizeLangCode(sourceLang);
  const tgt = normalizeLangCode(targetLang);
  const key = `${src}->${tgt}`;
  if (nativeTranslatorCache.has(key)) return nativeTranslatorCache.get(key);
  const det = detectNativeTranslatorApi();
  if (!det.available) {
    throw new Error(det.reason === 'firefox-unexposed'
      ? 'Firefox does not expose window.Translator to web pages yet. Use Bergamot WASM instead.'
      : 'Native browser Translator API is unavailable in this browser.');
  }
  onStatus?.(`Initializing native Translator (${src}→${tgt})…`);
  const promise = (async () => {
    if (typeof det.api.availability === 'function') {
      const avail = await det.api.availability({ sourceLanguage: src, targetLanguage: tgt });
      if (avail === 'unavailable') {
        throw new Error(`Native Translator pair ${src}→${tgt} is unavailable.`);
      }
    }
    return det.api.create({
      sourceLanguage: src,
      targetLanguage: tgt,
      monitor(m) {
        m?.addEventListener?.('downloadprogress', (e) => {
          if (Number.isFinite(e?.loaded)) {
            onStatus?.(`Native Translator ${Math.round(e.loaded * 100)}%`);
          }
        });
      },
    });
  })().catch((err) => {
    nativeTranslatorCache.delete(key);
    throw err;
  });
  nativeTranslatorCache.set(key, promise);
  return promise;
}

/**
 * Create a same-origin Blob Worker for Bergamot WASM with rewritten CDN asset URLs
 * and fixed GCS model file URLs so Bergamot never throws SecurityError or hangs.
 */
async function getBergamotTranslator(onStatus) {
  if (!bergamotInstancePromise) {
    bergamotInstancePromise = (async () => {
      onStatus?.('Loading Bergamot WASM (~25 MB)…');
      const [mod, workerResp] = await Promise.all([
        import(/* @vite-ignore */ BERGAMOT_CDN_URL),
        fetch(BERGAMOT_WORKER_URL, { credentials: 'omit' }),
      ]);
      if (!workerResp.ok) {
        throw new Error(`Bergamot worker fetch failed (${workerResp.status})`);
      }
      const rawWorkerCode = await workerResp.text();
      const wasmAbsUrl = `${BERGAMOT_PKG_BASE}/worker/bergamot-translator-worker.wasm`;
      const glueAbsUrl = `${BERGAMOT_PKG_BASE}/worker/bergamot-translator-worker.js`;
      const patchedWorkerCode = rawWorkerCode
        .replace(/new URL\(['"]\.\/bergamot-translator-worker\.wasm['"],\s*self\.location\)/g, JSON.stringify(wasmAbsUrl))
        .replace(/['"]bergamot-translator-worker\.js['"]/g, JSON.stringify(glueAbsUrl));

      const { BatchTranslator, TranslatorBacking } = mod;

      class CorsSafeBergamotBacking extends TranslatorBacking {
        async loadModelRegistery() {
          const response = await fetch(this.registryUrl, { credentials: 'omit' });
          if (!response.ok) throw new Error(`Bergamot registry failed (${response.status})`);
          const registry = await response.json();
          return Array.from(Object.entries(registry), ([key, files]) => {
            const from = key.substring(0, 2);
            const to = key.substring(2, 4);
            const fixedFiles = {};
            for (const [part, file] of Object.entries(files || {})) {
              if (file && typeof file.name === 'string' && !/^https?:/i.test(file.name)) {
                fixedFiles[part] = { ...file, name: `${BERGAMOT_MODEL_BASE}/${from}${to}/${file.name}` };
              } else {
                fixedFiles[part] = file;
              }
            }
            return { from, to, files: fixedFiles };
          });
        }

        async loadWorker() {
          const blob = new Blob([patchedWorkerCode], { type: 'application/javascript' });
          const blobUrl = URL.createObjectURL(blob);
          const worker = new Worker(blobUrl);
          let serial = 0;
          const pending = new Map();
          const failAll = (err) => {
            const e = err instanceof Error ? err : new Error(String(err?.message || err || 'Bergamot worker error'));
            for (const [, entry] of pending) entry.reject(e);
            pending.clear();
          };
          const call = (name, ...args) => new Promise((accept, reject) => {
            const id = ++serial;
            pending.set(id, {
              accept,
              reject,
              callsite: { message: `${name}()`, stack: new Error().stack },
            });
            worker.postMessage({ id, name, args });
          });
          worker.addEventListener('message', ({ data: { id, result, error } }) => {
            if (!pending.has(id)) return;
            const { accept, reject, callsite } = pending.get(id);
            pending.delete(id);
            if (error !== undefined) {
              reject(Object.assign(new Error(error.message || 'Bergamot worker error'), error, {
                message: `${error.message} (${callsite.message})`,
              }));
            } else {
              accept(result);
            }
          });
          worker.addEventListener('error', (ev) => {
            failAll(ev?.error || new Error(ev?.message || 'Bergamot WASM worker error'));
          });
          try {
            await withTimeout(call('initialize', this.options), 25000, 'Bergamot WASM initialization timed out');
          } finally {
            URL.revokeObjectURL(blobUrl);
          }
          return {
            worker,
            exports: new Proxy({}, {
              get(_target, name) {
                if (name !== 'then') return (...args) => call(name, ...args);
              },
            }),
          };
        }
      }

      const backing = new CorsSafeBergamotBacking({
        registryUrl: BERGAMOT_REGISTRY_URL,
        pivotLanguage: 'en',
        downloadTimeout: 30000,
      });
      return new BatchTranslator({ workers: 1, batchSize: 4, pivotLanguage: 'en' }, backing);
    })().catch((err) => {
      bergamotInstancePromise = null;
      throw err;
    });
  }
  return bergamotInstancePromise;
}

async function getOpusPipelineFallback(modelId, onStatus) {
  if (!opusPipelinePromises.has(modelId)) {
    const p = (async () => {
      const { pipeline } = await loadTransformers(onStatus);
      onStatus?.(`Loading ${modelId.split('/')[1]} (q8)…`);
      return pipeline('translation', modelId, {
        dtype: 'q8',
        progress_callback: (ev) => {
          if (ev?.status === 'progress' && Number.isFinite(ev.progress)) {
            onStatus?.(`${modelId.split('/')[1]} ${Math.round(ev.progress)}%`);
          }
        },
      });
    })().catch((err) => {
      opusPipelinePromises.delete(modelId);
      throw err;
    });
    opusPipelinePromises.set(modelId, p);
  }
  return opusPipelinePromises.get(modelId);
}

async function translateStrings({
  texts = [],
  engineId = 'bergamot',
  sourceLang = 'en',
  targetLang = 'es',
  onStatus = null,
  signal = null,
}) {
  const src = normalizeLangCode(sourceLang);
  const tgt = normalizeLangCode(targetLang);
  if (!texts.length || src === tgt) return texts;

  if (engineId === 'native-translator') {
    const tr = await getNativeTranslator(src, tgt, onStatus);
    const out = [];
    for (let i = 0; i < texts.length; i++) {
      if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      out.push(String(await tr.translate(texts[i]) || '').trim());
    }
    return out;
  }

  if (engineId === 'bergamot') {
    const tr = await getBergamotTranslator(onStatus);
    onStatus?.(`Translating ${texts.length} line(s) (Bergamot)…`);
    const results = await withTimeout(
      Promise.all(texts.map(async (txt) => {
        const res = await tr.translate({ from: src, to: tgt, text: String(txt || ''), html: false });
        return String(res?.target?.text || '').trim();
      })),
      35000,
      'Bergamot translation timed out'
    ).catch((err) => {
      // Reset cached broken Bergamot instance if it timed out or crashed so retries start fresh
      if (/timed out|worker/i.test(String(err?.message || ''))) {
        bergamotInstancePromise = null;
      }
      throw err;
    });
    return results;
  }

  if (engineId === 'opus-mt-en-es' || engineId === 'opus-mt-en-romance' || engineId === 'nllb-200-600m') {
    if (typeof Worker !== 'undefined') {
      const res = await callSubtitleWorker(
        { type: 'translate-batch', texts, modelId: engineId, sourceLang: src, targetLang: tgt },
        { onStatus, signal }
      );
      return Array.isArray(res?.translations) ? res.translations : texts;
    }
    const repo = engineId === 'opus-mt-en-romance'
      ? 'Xenova/opus-mt-en-ROMANCE'
      : (engineId === 'nllb-200-600m' ? 'Xenova/nllb-200-distilled-600M' : 'Xenova/opus-mt-en-es');
    const tr = await getOpusPipelineFallback(repo, onStatus);
    const out = [];
    for (let i = 0; i < texts.length; i++) {
      const input = engineId === 'opus-mt-en-romance' ? `>>${tgt}<< ${texts[i]}` : texts[i];
      const res = await tr(input);
      out.push(String(res?.[0]?.translation_text || '').trim());
    }
    return out;
  }

  throw new Error(`Unsupported translation engine: ${engineId}`);
}

/**
 * Translate an array of cues using the chosen engine, preserving originals and recording
 * per-engine output under `cue.translations[lang]` and `cue.translations[`${lang}:${engineId}`]`.
 */
export async function translateCues(cues, {
  engineId = 'bergamot',
  sourceLang = 'en',
  targetLang = 'es',
  glossary = null,
  onStatus = null,
  signal = null,
} = {}) {
  const src = normalizeLangCode(sourceLang);
  const tgt = normalizeLangCode(targetLang);
  if (!Array.isArray(cues) || !cues.length || src === tgt) return cues;

  const texts = cues.map((c) => String(c.text || '').trim());
  const translated = await translateStrings({
    texts,
    engineId,
    sourceLang: src,
    targetLang: tgt,
    onStatus,
    signal,
  });

  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    const rawTranslated = String(translated[i] || '').trim();
    const { text: finalText, applied } = applyGlossaryTerms(rawTranslated, glossary);
    if (!cue.translations || typeof cue.translations !== 'object') cue.translations = {};
    const record = {
      text: finalText || rawTranslated,
      engine: engineId,
      glossaryApplied: applied,
      updatedAt: new Date().toISOString(),
    };
    cue.translations[tgt] = record;
    cue.translations[`${tgt}:${engineId}`] = record;
  }
  return cues;
}

/**
 * Progressive / streaming live transcription + translation pipeline:
 * Decodes audio once, processes 8-second speech windows prioritized around the active
 * playhead inside `subtitleWorker.js`, and yields translated cues incrementally after every window.
 */
export async function streamTranscribeAndTranslateAudioBlob(audioBlob, {
  asrModelId = 'tinyasr',
  engineId = 'bergamot',
  getEngineId = null,
  sourceLang = 'en',
  targetLang = 'es',
  prioritySec = 0,
  glossary = null,
  signal = null,
  onStatus = null,
  onCuesUpdate = null,
} = {}) {
  if (!audioBlob) throw new Error('No audio track available for transcription.');
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
  onStatus?.('Decoding audio (16 kHz)…');
  const pcm = await decodeBlobTo16kMono(audioBlob);
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

  // TinyASR has native streaming VAD & 5s incremental commits; run prioritized tail then head so seek works cleanly.
  if (asrModelId === 'tinyasr') {
    const startSample = Math.max(0, Math.min(pcm.length, Math.floor((Number(prioritySec) || 0) * 16000)));
    const segments = startSample > 16000
      ? [
          { startSample, endSample: pcm.length, startSec: startSample / 16000 },
          { startSample: 0, endSample: startSample, startSec: 0 },
        ]
      : [{ startSample: 0, endSample: pcm.length, startSec: 0 }];

    let accumulated = [];
    let pendingTranslateChain = Promise.resolve();
    for (let sIdx = 0; sIdx < segments.length; sIdx++) {
      if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      const seg = segments[sIdx];
      const slice = pcm.slice(seg.startSample, seg.endSample);
      await callSubtitleWorker(
        { type: 'transcribe-window', pcm: slice, startSec: seg.startSec, asrModelId: 'tinyasr', sourceLang },
        {
          onStatus,
          signal,
          onChunkCues: (data) => {
            const rawCues = Array.isArray(data?.cues) ? data.cues : [];
            if (!rawCues.length) return;
            pendingTranslateChain = pendingTranslateChain.then(async () => {
              if (signal?.aborted) return;
              const currentEngine = typeof getEngineId === 'function' ? (getEngineId() || engineId) : engineId;
              await translateCues(rawCues, {
                engineId: currentEngine,
                sourceLang,
                targetLang,
                glossary,
                onStatus,
                signal,
              });
              accumulated = mergeOverlappingCues([...accumulated, ...rawCues]);
              onCuesUpdate?.(accumulated, {
                completedWindows: sIdx + 1,
                totalWindows: segments.length,
                engineId: currentEngine,
              });
            });
          },
        }
      );
      await pendingTranslateChain;
    }
    return accumulated;
  }

  const windows = computeSpeechWindows(pcm, {
    windowSec: 8,
    overlapSec: 0.75,
    prioritySec,
  });

  let accumulated = [];
  for (let i = 0; i < windows.length; i++) {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    const w = windows[i];
    const slice = pcm.slice(w.startSample, w.endSample);
    onStatus?.(`Live ${i + 1}/${windows.length} (${Math.round(w.startSec)}s)…`);
    const res = await callSubtitleWorker(
      { type: 'transcribe-window', pcm: slice, startSec: w.startSec, asrModelId, sourceLang },
      { onStatus, signal }
    );
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    const rawCues = Array.isArray(res?.cues) ? res.cues : [];
    if (rawCues.length) {
      const currentEngine = typeof getEngineId === 'function' ? (getEngineId() || engineId) : engineId;
      await translateCues(rawCues, {
        engineId: currentEngine,
        sourceLang,
        targetLang,
        glossary,
        onStatus,
        signal,
      });
      accumulated = mergeOverlappingCues([...accumulated, ...rawCues]);
      onCuesUpdate?.(accumulated, {
        completedWindows: i + 1,
        totalWindows: windows.length,
        engineId: currentEngine,
      });
    }
  }
  return accumulated;
}
