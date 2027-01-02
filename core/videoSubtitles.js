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

function callSubtitleWorker(payload, { onStatus = null, onChunkCues = null, signal = null, timeoutMs = 180000, maxTimeoutMs = 600000 } = {}) {
  const worker = getSubtitleWorker();
  if (!worker) return Promise.reject(new Error('Web Worker unavailable in this environment.'));
  if (signal?.aborted) return Promise.reject(new DOMException('Cancelled', 'AbortError'));
  const id = ++subWorkerSeq;
  return new Promise((resolve, reject) => {
    let abortHandler = null;
    let idleTimer = null;
    let hardTimer = null;
    const clearTimers = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
    };
    const cleanup = () => {
      clearTimers();
      if (abortHandler && signal) signal.removeEventListener('abort', abortHandler);
    };
    const failTimeout = () => {
      if (!subWorkerPending.has(id)) return;
      subWorkerPending.delete(id);
      cleanup();
      resetSubtitleWorker('Subtitle worker timeout');
      reject(new Error('Subtitle worker timed out.'));
    };
    const bumpIdleTimer = () => {
      if (timeoutMs <= 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(failTimeout, timeoutMs);
    };
    bumpIdleTimer();
    if (maxTimeoutMs > 0) hardTimer = setTimeout(failTimeout, maxTimeoutMs);
    subWorkerPending.set(id, {
      onStatus: (msg) => {
        // Active downloads/inference emit status updates: keep the idle watchdog alive.
        bumpIdleTimer();
        onStatus?.(msg);
      },
      onChunkCues: (data) => {
        bumpIdleTimer();
        onChunkCues?.(data);
      },
      resolve: (data) => {
        cleanup();
        resolve(data);
      },
      reject: (err) => {
        cleanup();
        // Reset worker on fatal WASM OOM/abort so the corrupted Emscripten heap is not reused.
        if (/out of WASM memory|Aborted\(\)|memory access out of bounds/i.test(String(err?.message || ''))) {
          resetSubtitleWorker('WASM abort reset');
        }
        reject(err);
      },
    });
    if (signal) {
      abortHandler = () => {
        if (subWorkerPending.has(id)) {
          subWorkerPending.delete(id);
          cleanup();
          // Cooperative cancel: keep worker & loaded WASM/ONNX models warm in RAM.
          try { subWorker?.postMessage({ type: 'cancel', id }); } catch { /* ignore */ }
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
    if (cue.actor) unit.actor = cue.actor;
    if (cue.subject) unit.subject = cue.subject;
    if (Array.isArray(cue.tags) && cue.tags.length) unit.tags = [...cue.tags];
    if (cue.origin) unit.origin = cue.origin;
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

export function computeEffectiveCueWindow(cues, i, { leadMs = 0, tailMs = 0, overlapMode = 'queue' } = {}) {
  const c = cues[i];
  const rawStart = Number(c?.startMs || 0);
  const rawEnd = Math.max(rawStart + 450, Number(c?.endMs || (rawStart + 1500)));
  const lead = Number.isFinite(Number(leadMs)) ? Number(leadMs) : 0;
  const tail = Math.max(0, Number.isFinite(Number(tailMs)) ? Number(tailMs) : 0);

  let startMs = rawStart;
  let endMs = rawEnd + tail;
  if (lead < 0) {
    // Stretch start earlier into silence without changing endMs (tail extends endMs independently).
    startMs = Math.max(0, rawStart + lead);
  } else if (lead > 0) {
    // Positive delay shifts start and end forward to avoid truncating reading duration.
    startMs = rawStart + lead;
    endMs = rawEnd + lead + tail;
  }

  if (overlapMode !== 'carousel' && i > 0) {
    // Sequential (single-speaker) mode: do not start next cue before previous cue finishes.
    const prevRawEnd = Math.max(Number(cues[i - 1]?.startMs || 0) + 450, Number(cues[i - 1]?.endMs || 0));
    const prevEffectiveEnd = lead > 0 ? prevRawEnd + lead + tail : prevRawEnd + tail;
    if (startMs < prevEffectiveEnd) {
      startMs = prevEffectiveEnd;
      if (endMs < startMs + 250) endMs = startMs + 250;
    }
  }

  return { startMs, endMs };
}

export function findActiveCuesWithTiming(cues = [], nowMs = 0, { leadMs = 0, tailMs = 0, overlapMode = 'queue' } = {}) {
  if (!Array.isArray(cues) || !cues.length) {
    return { activeCues: [], primary: null, inGap: true, prevIndex: -1, nextIndex: -1 };
  }
  const t = Math.max(0, Number(nowMs) || 0);
  const activeCues = [];
  let prevIndex = -1;
  let nextIndex = -1;

  for (let i = 0; i < cues.length; i++) {
    const win = computeEffectiveCueWindow(cues, i, { leadMs, tailMs, overlapMode });
    if (t >= win.startMs && t <= win.endMs) {
      activeCues.push({ cue: cues[i], index: i, startMs: win.startMs, endMs: win.endMs });
    } else if (t > win.endMs) {
      prevIndex = i;
    } else if (nextIndex === -1 && t < win.startMs) {
      nextIndex = i;
    }
  }

  if (!activeCues.length) {
    return { activeCues: [], primary: null, inGap: true, prevIndex, nextIndex };
  }
  // In queue mode pick the latest active cue if any overlap remains; in carousel mode keep all active cues.
  const primary = activeCues[activeCues.length - 1];
  return {
    activeCues: overlapMode === 'carousel' ? activeCues : [primary],
    primary,
    inGap: false,
    prevIndex,
    nextIndex,
  };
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

export function isRtlLanguage(lang = '') {
  const code = String(lang || '').trim().toLowerCase().split(/[-_]/)[0];
  return code === 'ar' || code === 'he' || code === 'iw' || code === 'fa' || code === 'ur' || code === 'yi';
}

/**
 * Progressive word/syllable-span reveal (`typespan` mode):
 * Returns the full sequence of tokens with per-token state (`spoken`, `current`, `pending`)
 * so the renderer keeps full layout width fixed from frame 0 (zero horizontal jumping).
 * Uses real `cue.words` timestamps when available and requested, or proportional syllable cadence.
 */
export function computeTypeSpanTokens(text = '', entry = null, nowMs = 0, { useWordTimings = false } = {}) {
  const full = String(text || '');
  if (!full.trim()) return { tokens: [], spokenCount: 0, currentIndex: -1, done: true, mode: 'empty' };
  const startMs = Number(entry?.startMs ?? entry?.cue?.startMs ?? 0);
  const endMs = Math.max(startMs + 250, Number(entry?.endMs ?? entry?.cue?.endMs ?? (startMs + 1500)));
  const t = Number(nowMs) || 0;
  const rawTokens = full.match(/\S+/g) || [];
  if (!rawTokens.length) return { tokens: [], spokenCount: 0, currentIndex: -1, done: true, mode: 'empty' };

  const timedWords = useWordTimings && Array.isArray(entry?.cue?.words) && entry.cue.words.length
    ? entry.cue.words
    : null;
  if (timedWords && timedWords.length) {
    // Only trust timedWords if the cue text roughly matches; otherwise fall back to proportional cadence.
    const ratio = timedWords.length / Math.max(1, rawTokens.length);
    if (ratio >= 0.5 && ratio <= 2.0) {
      let activeWords = 0;
      for (let i = 0; i < timedWords.length; i++) {
        if (t >= Number(timedWords[i]?.startMs ?? startMs)) activeWords += 1;
        else break;
      }
      const mappedCount = activeWords >= timedWords.length
        ? rawTokens.length
        : Math.min(rawTokens.length, Math.max(0, Math.round((activeWords / timedWords.length) * rawTokens.length)));
      const currentIndex = mappedCount > 0 && mappedCount <= rawTokens.length ? mappedCount - 1 : -1;
      const done = mappedCount >= rawTokens.length && t >= Number(timedWords[timedWords.length - 1]?.endMs ?? startMs);
      return {
        tokens: rawTokens.map((tok, i) => ({
          text: tok,
          state: i < currentIndex ? 'spoken' : (i === currentIndex ? (done ? 'spoken' : 'current') : 'pending'),
        })),
        spokenCount: mappedCount,
        currentIndex: done ? -1 : currentIndex,
        done,
        mode: 'word-timings',
      };
    }
  }

  if (t <= startMs) {
    return {
      tokens: rawTokens.map((tok) => ({ text: tok, state: 'pending' })),
      spokenCount: 0,
      currentIndex: -1,
      done: false,
      mode: 'waiting',
    };
  }

  // Approximate syllable/pronunciation weight per word token so longer words & punctuation hold naturally.
  const weights = new Float32Array(rawTokens.length);
  let totalW = 0;
  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i];
    const vowelGroups = (tok.match(/[aeiouáéíóúüàèìòùy]+/gi) || []).length;
    let w = Math.max(1, vowelGroups) * 1.15 + Math.min(2.5, tok.length * 0.14);
    if (/[.?!…]$/.test(tok)) w += 2.2;
    else if (/[,;:]$/.test(tok)) w += 1.1;
    weights[i] = w;
    totalW += w;
  }

  const typingSpan = Math.max(220, (endMs - startMs) * 0.9);
  const progress = Math.max(0, Math.min(1, (t - startMs) / typingSpan));
  if (progress >= 1) {
    return {
      tokens: rawTokens.map((tok) => ({ text: tok, state: 'spoken' })),
      spokenCount: rawTokens.length,
      currentIndex: -1,
      done: true,
      mode: 'cadence',
    };
  }

  const targetW = progress * totalW;
  let acc = 0;
  let spokenCount = 0;
  for (let i = 0; i < rawTokens.length; i++) {
    acc += weights[i];
    spokenCount = i + 1;
    if (acc >= targetW) break;
  }
  const currentIndex = Math.max(0, spokenCount - 1);
  return {
    tokens: rawTokens.map((tok, i) => ({
      text: tok,
      state: i < currentIndex ? 'spoken' : (i === currentIndex ? 'current' : 'pending'),
    })),
    spokenCount,
    currentIndex,
    done: false,
    mode: 'cadence',
  };
}

/**
 * Mechanical typewriter reveal synced to pronunciation/punctuation cadence,
 * or directly to real per-word timestamps (`cue.words`) when the ASR model provides them.
 */
export function computeTypewriterVisibleText(text = '', entry = null, nowMs = 0, { useWordTimings = false } = {}) {
  const full = String(text || '');
  if (!full) return { text: '', done: true, mode: 'empty' };
  const startMs = Number(entry?.startMs ?? entry?.cue?.startMs ?? 0);
  const endMs = Math.max(startMs + 250, Number(entry?.endMs ?? entry?.cue?.endMs ?? (startMs + 1500)));
  const t = Number(nowMs) || 0;
  if (t <= startMs) return { text: '', done: false, mode: 'waiting' };

  const words = useWordTimings && Array.isArray(entry?.cue?.words) && entry.cue.words.length
    ? entry.cue.words
    : null;
  if (words) {
    let out = '';
    let shownWords = 0;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const wStart = Number(w?.startMs ?? startMs);
      if (t < wStart) break;
      const tok = String(w?.text || '').trim();
      if (!tok) continue;
      if (!out) out = tok;
      else if (w?.join || /^[,.;:!?%)\]}]$/.test(tok)) out += tok;
      else out += ` ${tok}`;
      shownWords += 1;
    }
    if (shownWords >= words.length) return { text: full, done: true, mode: 'word-timings' };
    return { text: out, done: false, mode: 'word-timings' };
  }

  // Weighted mechanical cadence: punctuation inserts realistic keystroke pauses,
  // vowels/consonants type briskly, finishing at ~88% of effective window for reading comfort.
  const weights = new Float32Array(full.length);
  let totalW = 0;
  for (let i = 0; i < full.length; i++) {
    const ch = full[i];
    let w = 1.0;
    if (ch === '\n') w = 4.2;
    else if (/[.?!…]/.test(ch)) w = 5.0;
    else if (/[,;:]/.test(ch)) w = 2.8;
    else if (/\s/.test(ch)) w = 0.55;
    else if (/[aeiouáéíóúü]/i.test(ch)) w = 0.9;
    else if (/[A-ZÁÉÍÓÚÑ]/.test(ch)) w = 1.25;
    // Slight deterministic mechanical micro-jitter per character index (no frame flicker).
    w *= 0.88 + ((i * 37) % 7) * 0.04;
    weights[i] = w;
    totalW += w;
  }

  const typingSpan = Math.max(220, (endMs - startMs) * 0.88);
  const progress = Math.max(0, Math.min(1, (t - startMs) / typingSpan));
  if (progress >= 1) return { text: full, done: true, mode: 'cadence' };

  const targetW = progress * totalW;
  let acc = 0;
  let count = 0;
  for (let i = 0; i < full.length; i++) {
    acc += weights[i];
    count = i + 1;
    if (acc >= targetW) break;
  }
  return { text: full.slice(0, count), done: count >= full.length, mode: 'cadence' };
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

export const AUDIO_PREP_PRESETS = [
  { id: 'raw16k', label: 'Raw 16 kHz (no filtering)', filtering: false, normalize: false },
  { id: 'norm16k', label: 'Normalize (safe for TinyASR peaks)', filtering: false, normalize: true },
  { id: 'bandpass16k', label: 'Voice bandpass 100–7000 Hz + Normalize (PSX FMV)', filtering: true, normalize: true },
];

export const CONTEXT_ANALYZERS = [
  { id: 'none', label: 'Off (0 MB · default)', approxSize: '0 MB', events: false, diarization: false },
  { id: 'yamnet', label: 'Sound events — YAMNet', approxSize: '~15 MB', events: true, diarization: false },
  { id: 'diarize', label: 'Speakers — Pyannote + WeSpeaker', approxSize: '~31 MB', events: false, diarization: true },
  { id: 'both', label: 'Sound events + Speakers', approxSize: '~46 MB', events: true, diarization: true },
];

/**
 * Attach non-LLM context analysis (YAMNet AudioSet events + anonymous speaker turns)
 * onto subtitle cues without overwriting pre-existing manual/PLOTSuite speaker metadata.
 */
export function alignContextToCues(cues = [], { events = [], turns = [] } = {}) {
  if (!Array.isArray(cues) || !cues.length) return cues;
  const evList = Array.isArray(events) ? events : [];
  const turnList = Array.isArray(turns) ? turns : [];
  for (const cue of cues) {
    if (!cue || typeof cue !== 'object') continue;
    const cStart = Number(cue.startMs || 0) / 1000;
    const cEnd = Math.max(cStart + 0.25, Number(cue.endMs || 0) / 1000);

    if (!cue.speaker && turnList.length) {
      const overlapBySpeaker = new Map();
      for (const turn of turnList) {
        const ov = Math.min(cEnd, Number(turn.endSec || 0)) - Math.max(cStart, Number(turn.startSec || 0));
        if (ov > 0.05 && turn.speaker) {
          overlapBySpeaker.set(turn.speaker, (overlapBySpeaker.get(turn.speaker) || 0) + ov);
        }
      }
      let bestSpk = '';
      let bestOv = 0;
      for (const [spk, ov] of overlapBySpeaker.entries()) {
        if (ov > bestOv) {
          bestOv = ov;
          bestSpk = spk;
        }
      }
      if (bestSpk) cue.speaker = bestSpk;
    }

    if (evList.length) {
      const scoreByLabel = new Map();
      for (const ev of evList) {
        const ov = Math.min(cEnd, Number(ev.endSec || 0)) - Math.max(cStart, Number(ev.startSec || 0));
        if (ov > 0 && ev.label) {
          const prev = scoreByLabel.get(ev.label) || 0;
          if (Number(ev.score || 0) > prev) scoreByLabel.set(ev.label, Number(ev.score || 0));
        }
      }
      const topLabels = [...scoreByLabel.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 2)
        .map(([lbl]) => String(lbl).replace(/,/g, '').trim());
      if (topLabels.length) {
        const existing = Array.isArray(cue.tags) ? cue.tags : [];
        const merged = [...existing];
        for (const lbl of topLabels) {
          if (lbl && !merged.includes(lbl)) merged.push(lbl);
        }
        cue.tags = merged;
      }
    }
  }
  return cues;
}

/**
 * Pure soft peak/RMS normalizer for mono Float32 PCM (0 KB deps, Node & browser safe).
 * Prevents loud PSX SFX peaks (~0.98) from choking Silero VAD / TinyASR without clipping voice.
 */
export function normalizePcmSoft(pcm, { targetRms = 0.16, maxPeak = 0.72, maxGain = 3.5 } = {}) {
  if (!pcm?.length) return pcm;
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const v = Math.abs(pcm[i] || 0);
    if (v > peak) peak = v;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / pcm.length);
  if (!(rms > 1e-5) || !(peak > 1e-5)) return pcm;
  const gainRms = targetRms / rms;
  const gainPeak = maxPeak / peak;
  const gain = Math.min(maxGain, Math.min(gainRms, gainPeak));
  if (Math.abs(gain - 1) < 0.05) return pcm;
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const s = pcm[i] * gain;
    out[i] = s > 0.99 ? 0.99 : (s < -0.99 ? -0.99 : s);
  }
  return out;
}

async function decodeBlobTo16kMono(audioBlob, { audioPreset = 'raw16k' } = {}) {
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
  const useBandpass = audioPreset === 'bandpass16k';
  const useNormalize = audioPreset === 'norm16k' || audioPreset === 'bandpass16k';
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  let pcm;
  if (OfflineCtx && (decoded.sampleRate !== targetRate || useBandpass)) {
    const off = new OfflineCtx(1, targetLen, targetRate);
    const src = off.createBufferSource();
    src.buffer = decoded;
    if (useBandpass && typeof off.createBiquadFilter === 'function') {
      const hp = off.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 100;
      const lp = off.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 7000;
      src.connect(hp);
      hp.connect(lp);
      lp.connect(off.destination);
    } else {
      src.connect(off.destination);
    }
    src.start(0);
    const rendered = await off.startRendering();
    pcm = rendered.getChannelData(0);
  } else {
    pcm = decoded.getChannelData(0);
  }
  return useNormalize ? normalizePcmSoft(pcm) : pcm;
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

export async function warmNativeTranslator(sourceLang = 'en', targetLang = 'es', onStatus = null) {
  const det = detectNativeTranslatorApi();
  if (!det.available) return null;
  try {
    return await getNativeTranslator(sourceLang, targetLang, onStatus);
  } catch {
    return null;
  }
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
    }).catch((err) => {
      const msg = String(err?.message || err || '');
      if (/unable to create translator/i.test(msg)) {
        throw new Error(`Chrome Native Translator (${src}→${tgt}) is not ready — open chrome://on-device-translation-internals or use Opus ES.`);
      }
      throw err;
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
          let response;
          try {
            response = await fetch(this.registryUrl, { credentials: 'omit' });
          } catch {
            throw new Error(
              'Bergamot registry blocked by CORS (storage.googleapis.com/bergamot-models-sandbox sends no Access-Control-Allow-Origin). Use Native (Chrome/Edge) or Opus ES (cached locally).'
            );
          }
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
  batchIndex = 0,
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
    const batchTag = batchIndex > 0 ? ` batch ${batchIndex}` : '';
    onStatus?.(`Translate · Bergamot${batchTag} (${texts.length} lines)…`);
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
        { type: 'translate-batch', texts, modelId: engineId, sourceLang: src, targetLang: tgt, batchIndex },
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
  batchIndex = 0,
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
    batchIndex,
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
export const MODEL_CACHE_NAMES = {
  tinyAsr: 'rdk-pg-tinyasr-v1',
  models: 'rdk-pg-models-v1',
  transformers: 'transformers-cache',
};

export function isModelCacheName(name) {
  const k = String(name || '');
  return k === MODEL_CACHE_NAMES.transformers
    || k.startsWith('rdk-pg-tinyasr-')
    || k.startsWith('rdk-pg-models-');
}

function computePcmStats(pcm, sampleRate = 16000) {
  if (!pcm?.length) return { rms: 0, peak: 0, durationSec: 0 };
  const step = Math.max(1, Math.floor(pcm.length / 24000));
  let sumSq = 0;
  let peak = 0;
  let count = 0;
  for (let i = 0; i < pcm.length; i += step) {
    const v = Math.abs(pcm[i] || 0);
    if (v > peak) peak = v;
    sumSq += v * v;
    count += 1;
  }
  return {
    rms: count ? Math.sqrt(sumSq / count) : 0,
    peak,
    durationSec: pcm.length / sampleRate,
  };
}

export async function streamTranscribeAndTranslateAudioBlob(audioBlob, {
  asrModelId = 'tinyasr',
  engineId = 'bergamot',
  getEngineId = null,
  sourceLang = 'en',
  targetLang = 'es',
  audioPreset = 'raw16k',
  contextMode = 'none',
  skipTranslation = false,
  prioritySec = 0,
  glossary = null,
  signal = null,
  onStatus = null,
  onCuesUpdate = null,
  onSummary = null,
} = {}) {
  if (!audioBlob) throw new Error('No audio track available for transcription.');
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
  const shouldTranslate = !skipTranslation && normalizeLangCode(sourceLang) !== normalizeLangCode(targetLang);
  onStatus?.(audioPreset && audioPreset !== 'raw16k' ? `Decoding audio (16 kHz · ${audioPreset})…` : 'Decoding audio (16 kHz)…');
  const pcm = await decodeBlobTo16kMono(audioBlob, { audioPreset });
  const audioStats = computePcmStats(pcm, 16000);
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
    let chunkTranslateErrors = 0;
    let lastTranslationError = '';
    let batchCounter = 0;
    for (let sIdx = 0; sIdx < segments.length; sIdx++) {
      if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      const seg = segments[sIdx];
      const slice = pcm.slice(seg.startSample, seg.endSample);
      await callSubtitleWorker(
        {
          type: 'transcribe-window',
          pcm: slice,
          startSec: seg.startSec,
          asrModelId: 'tinyasr',
          sourceLang,
          segmentIndex: sIdx,
          segmentCount: segments.length,
        },
        {
          onStatus,
          signal,
          onChunkCues: (data) => {
            const rawCues = Array.isArray(data?.cues) ? data.cues : [];
            if (!rawCues.length) return;
            const currentBatch = ++batchCounter;
            pendingTranslateChain = pendingTranslateChain.then(async () => {
              if (signal?.aborted) return;
              const currentEngine = shouldTranslate
                ? (typeof getEngineId === 'function' ? (getEngineId() || engineId) : engineId)
                : 'none';
              if (shouldTranslate) {
                try {
                  await translateCues(rawCues, {
                    engineId: currentEngine,
                    sourceLang,
                    targetLang,
                    batchIndex: currentBatch,
                    glossary,
                    onStatus,
                    signal,
                  });
                } catch (err) {
                  if (err?.name === 'AbortError') throw err;
                  chunkTranslateErrors += 1;
                  lastTranslationError = err?.message || String(err || 'failed');
                  onStatus?.(`Translate error (showing original): ${lastTranslationError}`);
                }
              }
              accumulated = mergeOverlappingCues([...accumulated, ...rawCues]);
              onCuesUpdate?.(accumulated, {
                completedWindows: sIdx + 1,
                totalWindows: segments.length,
                engineId: currentEngine,
                translationSkipped: !shouldTranslate,
                translationErrors: chunkTranslateErrors,
                lastTranslationError,
              });
            }).catch((err) => {
              if (err?.name !== 'AbortError') {
                chunkTranslateErrors += 1;
                lastTranslationError = err?.message || String(err || 'failed');
                onStatus?.(`Subtitle chunk error: ${lastTranslationError}`);
              }
            });
          },
        }
      );
      await pendingTranslateChain;
    }
    let contextEvents = 0;
    let speakerCount = 0;
    let contextError = '';
    const ctxSpec = CONTEXT_ANALYZERS.find((x) => x.id === contextMode);
    if (ctxSpec && (ctxSpec.events || ctxSpec.diarization) && accumulated.length && !signal?.aborted) {
      try {
        onStatus?.(`Analyzing context (${ctxSpec.id})…`);
        const ctxRes = await callSubtitleWorker(
          { type: 'analyze-context', pcm, runEvents: ctxSpec.events, runDiarization: ctxSpec.diarization },
          { onStatus, signal }
        );
        alignContextToCues(accumulated, ctxRes || {});
        contextEvents = Array.isArray(ctxRes?.events) ? ctxRes.events.length : 0;
        speakerCount = Number(ctxRes?.speakerCount || 0);
        onCuesUpdate?.(accumulated, {
          completedWindows: segments.length,
          totalWindows: segments.length,
          engineId,
          contextEvents,
          speakerCount,
          translationSkipped: !shouldTranslate,
          translationErrors: chunkTranslateErrors,
          lastTranslationError,
        });
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        contextError = err?.message || String(err || 'context failed');
        onStatus?.(`Context warning: ${contextError}`);
      }
    }
    onSummary?.({
      ...audioStats,
      cueCount: accumulated.length,
      translationErrors: chunkTranslateErrors,
      lastTranslationError,
      translationSkipped: !shouldTranslate,
      contextMode,
      contextEvents,
      speakerCount,
      contextError,
    });
    return accumulated;
  }

  const windows = computeSpeechWindows(pcm, {
    windowSec: 8,
    overlapSec: 0.75,
    prioritySec,
  });

  let accumulated = [];
  let chunkTranslateErrors = 0;
  let lastTranslationError = '';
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
      const currentEngine = shouldTranslate
        ? (typeof getEngineId === 'function' ? (getEngineId() || engineId) : engineId)
        : 'none';
      if (shouldTranslate) {
        try {
          await translateCues(rawCues, {
            engineId: currentEngine,
            sourceLang,
            targetLang,
            batchIndex: i + 1,
            glossary,
            onStatus,
            signal,
          });
        } catch (err) {
          if (err?.name === 'AbortError') throw err;
          chunkTranslateErrors += 1;
          lastTranslationError = err?.message || String(err || 'failed');
          onStatus?.(`Translate error (showing original): ${lastTranslationError}`);
        }
      }
      accumulated = mergeOverlappingCues([...accumulated, ...rawCues]);
      onCuesUpdate?.(accumulated, {
        completedWindows: i + 1,
        totalWindows: windows.length,
        engineId: currentEngine,
        translationSkipped: !shouldTranslate,
        translationErrors: chunkTranslateErrors,
        lastTranslationError,
      });
    }
  }
  let contextEvents = 0;
  let speakerCount = 0;
  let contextError = '';
  const ctxSpec = CONTEXT_ANALYZERS.find((x) => x.id === contextMode);
  if (ctxSpec && (ctxSpec.events || ctxSpec.diarization) && accumulated.length && !signal?.aborted) {
    try {
      onStatus?.(`Analyzing context (${ctxSpec.id})…`);
      const ctxRes = await callSubtitleWorker(
        { type: 'analyze-context', pcm, runEvents: ctxSpec.events, runDiarization: ctxSpec.diarization },
        { onStatus, signal }
      );
      alignContextToCues(accumulated, ctxRes || {});
      contextEvents = Array.isArray(ctxRes?.events) ? ctxRes.events.length : 0;
      speakerCount = Number(ctxRes?.speakerCount || 0);
      onCuesUpdate?.(accumulated, {
        completedWindows: windows.length,
        totalWindows: windows.length,
        engineId,
        contextEvents,
        speakerCount,
        translationSkipped: !shouldTranslate,
        translationErrors: chunkTranslateErrors,
        lastTranslationError,
      });
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      contextError = err?.message || String(err || 'context failed');
      onStatus?.(`Context warning: ${contextError}`);
    }
  }
  onSummary?.({
    ...audioStats,
    cueCount: accumulated.length,
    translationErrors: chunkTranslateErrors,
    lastTranslationError,
    translationSkipped: !shouldTranslate,
    contextMode,
    contextEvents,
    speakerCount,
    contextError,
  });
  return accumulated;
}
