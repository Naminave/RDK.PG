/**
 * Dedicated ES Module Web Worker for client-side ASR (Telegram TinyASR, Whisper, Moonshine)
 * and ONNX translation (Opus-MT, NLLB-200).
 * Runs completely off the main UI thread so playback and HUD remain responsive.
 */

const TRANSFORMERS_CDN_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.2/+esm';
const ORT_WEB_CDN_BASE = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.21.0/dist';
const ORT_WEB_CDN_URL = `${ORT_WEB_CDN_BASE}/ort.min.mjs`;
const YAMNET_MODEL_URL = 'https://huggingface.co/audiomagic/yamnet-onnx/resolve/main/yamnet.onnx';
const YAMNET_CLASS_MAP_URL = 'https://huggingface.co/audiomagic/yamnet-onnx/resolve/main/yamnet_class_map.csv';
const DIAR_SEG_REPO = 'onnx-community/pyannote-segmentation-3.0';
const DIAR_EMB_REPO = 'onnx-community/wespeaker-voxceleb-resnet34-LM';
const MODELS_CACHE_NAME = 'rdk-pg-models-v1';
const TINYASR_WASM_URL = 'https://cdn.jsdelivr.net/gh/dkaraush/tinyasr@main/web/tinyasr.wasm';
const TINYASR_HF_BASE = 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models';
const TINYASR_CACHE_NAME = 'rdk-pg-tinyasr-v1';

const NLLB_LANG_MAP = {
  en: 'eng_Latn',
  es: 'spa_Latn',
  pt: 'por_Latn',
  fr: 'fra_Latn',
  de: 'deu_Latn',
  it: 'ita_Latn',
  ja: 'jpn_Jpan',
};

let transformersPromise = null;
let tinyAsrEnginePromise = null;
let yamnetEnginePromise = null;
let diarizerEnginePromise = null;
const asrPromises = new Map();
const translatorPromises = new Map();
const cancelledIds = new Set();

function assertNotCancelled(id) {
  if (cancelledIds.has(id)) {
    cancelledIds.delete(id);
    const err = new Error('Cancelled');
    err.name = 'AbortError';
    throw err;
  }
}

function yieldTurn() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function postStatus(id, message) {
  self.postMessage({ type: 'status', id, message });
}

function postProgressCues(id, cues, meta = {}) {
  self.postMessage({ type: 'chunk-cues', id, data: { cues, ...meta } });
}

async function getTransformers(id) {
  if (!transformersPromise) {
    postStatus(id, 'Loading Transformers.js worker…');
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

const ASR_REPO_MAP = {
  'tinyasr': { kind: 'tinyasr', label: 'TinyASR (Telegram)' },
  'whisper-base.en': { repo: 'Xenova/whisper-base.en', kind: 'whisper', label: 'Whisper Base' },
  'whisper-tiny.en': { repo: 'Xenova/whisper-tiny.en', kind: 'whisper', label: 'Whisper Tiny' },
  'moonshine-base': { repo: 'onnx-community/moonshine-base-ONNX', kind: 'moonshine', label: 'Moonshine Base' },
};

const TR_REPO_MAP = {
  'opus-mt-en-es': { repo: 'Xenova/opus-mt-en-es', kind: 'opus', label: 'Opus ES' },
  'opus-mt-en-romance': { repo: 'Xenova/opus-mt-en-ROMANCE', kind: 'opus-romance', label: 'Opus ROM' },
  'nllb-200-600m': { repo: 'Xenova/nllb-200-distilled-600M', kind: 'nllb', label: 'NLLB-200' },
};

async function writeModelCache(cache, url, buf, label, id) {
  if (!cache) return;
  const contentType = url.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream';
  try {
    await cache.put(url, new Response(buf, { headers: { 'Content-Type': contentType } }));
  } catch (err) {
    postStatus(id, `Cache warn (${label}): ${err?.message || 'quota exceeded'}`);
  }
}

async function fetchCachedBinary(url, label, id, onBytes, cacheName = TINYASR_CACHE_NAME) {
  let cache = null;
  if (typeof caches !== 'undefined') {
    try { cache = await caches.open(cacheName); } catch { cache = null; }
  }
  if (cache) {
    const hit = await cache.match(url, { ignoreVary: true });
    if (hit && hit.ok) {
      if (onBytes) postStatus(id, `${label} (cache)`);
      return hit.arrayBuffer();
    }
  }
  const resp = await fetch(url, { credentials: 'omit' });
  if (!resp.ok) throw new Error(`${label} download failed (${resp.status})`);
  const total = Number(resp.headers.get('content-length') || 0);
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const buf = await resp.arrayBuffer();
    await writeModelCache(cache, url, buf, label, id);
    return buf;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    assertNotCancelled(id);
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    if (total > 0 && onBytes) {
      postStatus(id, `DL · ${label} ${Math.min(100, Math.round((loaded / total) * 100))}%`);
    }
  }
  const blob = new Blob(chunks);
  const buf = await blob.arrayBuffer();
  await writeModelCache(cache, url, buf, label, id);
  return buf;
}

async function gunzipBuffer(buf) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('DecompressionStream(gzip) unsupported in this browser.');
  }
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

export function wordsToSubtitleCues(words, { offsetMs = 0, sourceLang = 'en', source = 'asr:tinyasr' } = {}) {
  if (!Array.isArray(words) || !words.length) return [];
  const cues = [];
  let group = [];

  const flush = () => {
    if (!group.length) return;
    let text = '';
    for (let i = 0; i < group.length; i++) {
      const w = group[i];
      const tok = String(w?.text || '').replace(/\s+/g, ' ').trim();
      if (!tok) continue;
      if (!text) text = tok;
      else if (w?.join || /^[,.;:!?%)\]}]$/.test(tok)) text += tok;
      else text += ` ${tok}`;
    }
    text = text.trim();
    if (text && !isNoiseHallucination(text)) {
      const s0 = Number(group[0]?.start ?? group[0]?.t ?? 0);
      const e0 = Number(group[group.length - 1]?.end ?? (s0 + 1.5));
      const startMs = Math.max(0, Math.round(offsetMs + s0 * 1000));
      const endMs = Math.max(startMs + 450, Math.round(offsetMs + Math.max(e0, s0 + 0.45) * 1000));
      const wordTimings = [];
      for (let i = 0; i < group.length; i++) {
        const w = group[i];
        const tok = String(w?.text || '').replace(/\s+/g, ' ').trim();
        if (!tok) continue;
        const ws = Math.max(startMs, Math.round(offsetMs + Number(w?.start ?? w?.t ?? s0) * 1000));
        const we = Math.max(ws + 40, Math.round(offsetMs + Number(w?.end ?? (ws - offsetMs) / 1000 + 0.16) * 1000));
        const item = { text: tok, startMs: ws, endMs: we };
        if (w?.join) item.join = true;
        wordTimings.push(item);
      }
      const cue = { startMs, endMs, text, sourceLang, source };
      if (wordTimings.length) cue.words = wordTimings;
      cues.push(cue);
    }
    group = [];
  };

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const prev = group[group.length - 1];
    if (prev) {
      const prevEnd = Number(prev.end ?? prev.start ?? 0);
      const curStart = Number(w?.start ?? w?.t ?? prevEnd);
      const firstStart = Number(group[0]?.start ?? group[0]?.t ?? curStart);
      const gap = curStart - prevEnd;
      const span = prevEnd - firstStart;
      const prevText = String(prev.text || '').trim();
      if (gap >= 0.85 || /[.?!…]$/.test(prevText) || group.length >= 12 || span >= 4.5) {
        flush();
      }
    }
    group.push(w);
  }
  flush();
  return cues;
}

async function getTinyAsrEngine(sourceLang, id) {
  const lang = String(sourceLang || 'en').toLowerCase().split('-')[0];
  const modelFile = ['es', 'it', 'pt'].includes(lang) ? 'en-es-it-pt.tzf.gz' : 'en-ru-uk.tzf.gz';
  const cacheKey = modelFile;
  if (!tinyAsrEnginePromise || tinyAsrEnginePromise.key !== cacheKey) {
    const promise = (async () => {
      postStatus(id, 'Loading TinyASR WASM (~35 MB)…');
      const [wasmBuf, vadGz, paraGz, modelGz] = await Promise.all([
        fetchCachedBinary(TINYASR_WASM_URL, 'TinyASR WASM', id, true),
        fetchCachedBinary(`${TINYASR_HF_BASE}/silero_vad.onnx.gz`, 'TinyASR VAD', id, false),
        fetchCachedBinary(`${TINYASR_HF_BASE}/tinypar.tpar.gz`, 'TinyASR Punct', id, false).catch(() => null),
        fetchCachedBinary(`${TINYASR_HF_BASE}/${modelFile}`, 'TinyASR Model', id, true),
      ]);
      postStatus(id, 'Initializing TinyASR…');
      const [vadBuf, paraBuf, modelBuf] = await Promise.all([
        gunzipBuffer(vadGz),
        paraGz ? gunzipBuffer(paraGz) : Promise.resolve(null),
        gunzipBuffer(modelGz),
      ]);
      const mod = await WebAssembly.compile(wasmBuf);
      const ex = new WebAssembly.Instance(mod, {
        env: { now: () => performance.now() / 1000 },
      }).exports;
      const MEM = ex.memory;
      const mem = () => new Uint8Array(MEM.buffer);
      const readStr = (p) => {
        if (!p) return null;
        const m = mem();
        let e = p;
        while (m[e]) e++;
        return new TextDecoder().decode(m.slice(p, e));
      };
      const put = (bytes) => {
        const p = ex.tinyasr_alloc(bytes.length);
        mem().set(bytes, p);
        return [p, bytes.length];
      };
      const cstr = (s) => put(new TextEncoder().encode(`${s}\0`));
      const free = ([p, n]) => ex.tinyasr_dealloc(p, n);
      const withPcm = (arr, fn) => {
        const p = ex.tinyasr_alloc(arr.length * 4);
        new Float32Array(MEM.buffer, p, arr.length).set(arr);
        try { return fn(p); } finally { ex.tinyasr_dealloc(p, arr.length * 4); }
      };

      const a = put(new Uint8Array(modelBuf));
      const v = put(new Uint8Array(vadBuf));
      const errPtr = ex.tinyasr_alloc(256);
      const modelPtr = ex.tinyasr_load(a[0], a[1], v[0], v[1], errPtr, 256);
      free(a);
      free(v);
      const errMsg = readStr(errPtr);
      ex.tinyasr_dealloc(errPtr, 256);
      if (!modelPtr) throw new Error(errMsg || 'TinyASR failed to load model');

      if (paraBuf) {
        const pb = put(new Uint8Array(paraBuf));
        const pe = ex.tinyasr_alloc(256);
        ex.tinyasr_set_para(modelPtr, pb[0], pb[1], pe, 256);
        free(pb);
        ex.tinyasr_dealloc(pe, 256);
      }

      return { ex, mem, readStr, cstr, free, withPcm, modelPtr };
    })().catch((err) => {
      tinyAsrEnginePromise = null;
      throw err;
    });
    tinyAsrEnginePromise = { key: cacheKey, promise };
  }
  return tinyAsrEnginePromise.promise;
}

async function handleTranscribeTinyAsr({ id, pcm, startSec = 0, sourceLang = 'en', segmentIndex = 0, segmentCount = 1 }) {
  const samples = pcm instanceof Float32Array ? pcm : new Float32Array(pcm || 0);
  const offsetMs = Math.max(0, Math.round(Number(startSec || 0) * 1000));
  const engine = await getTinyAsrEngine(sourceLang, id);
  assertNotCancelled(id);
  const { ex, mem, readStr, cstr, free, withPcm, modelPtr } = engine;
  const langCode = String(sourceLang || 'en').toLowerCase().split('-')[0] || 'en';
  const l = cstr(langCode);
  const errPtr = ex.tinyasr_alloc(512);
  mem()[errPtr] = 0;
  const fPtr = ex.tinyasr_file_new(modelPtr, l[0], 1, errPtr, 512);
  free(l);
  const errMsg = readStr(errPtr);
  ex.tinyasr_dealloc(errPtr, 512);
  if (!fPtr) throw new Error(errMsg || 'TinyASR session creation failed');

  const segTag = segmentCount > 1 ? ` seg ${segmentIndex + 1}/${segmentCount}` : '';
  const collected = [];
  const drain = () => {
    let emitted = [];
    for (let r; (r = ex.tinyasr_file_next(fPtr));) {
      const words = JSON.parse(readStr(r) || '[]');
      const nextCues = wordsToSubtitleCues(words, { offsetMs, sourceLang: langCode, source: 'asr:tinyasr' });
      if (nextCues.length) {
        collected.push(...nextCues);
        emitted.push(...nextCues);
      }
    }
    if (emitted.length) {
      postProgressCues(id, emitted, { offsetMs });
    }
  };

  try {
    const chunkLen = 80000; // 5s @ 16kHz
    const total = samples.length;
    for (let off = 0; off < total; off += chunkLen) {
      assertNotCancelled(id);
      const slice = samples.subarray(off, Math.min(off + chunkLen, total));
      postStatus(id, `Transcribing · TinyASR${segTag} ${Math.min(100, Math.round(((off + slice.length) / Math.max(1, total)) * 100))}%`);
      withPcm(slice, (p) => ex.tinyasr_file_push(fPtr, p, slice.length));
      drain();
      await yieldTurn();
    }
    assertNotCancelled(id);
    postStatus(id, `Transcribing · TinyASR${segTag} finalizing…`);
    ex.tinyasr_file_finish(fPtr);
    drain();
  } finally {
    ex.tinyasr_file_free(fPtr);
  }
  self.postMessage({ type: 'result', id, data: { cues: collected } });
}

function shortModelFile(file) {
  const base = String(file || '').split('/').pop() || '';
  if (!base) return '';
  if (base.includes('encoder')) return 'encoder';
  if (base.includes('decoder')) return 'decoder';
  if (base.includes('tokenizer')) return 'tokenizer';
  return base.replace(/_quantized\.onnx$|\.onnx$/i, '').slice(0, 14);
}

async function listCachedRepoFiles(repo) {
  const hit = new Set();
  if (typeof caches === 'undefined') return hit;
  try {
    const cache = await caches.open('transformers-cache');
    const keys = await cache.keys();
    const marker = `/${repo}/resolve/`;
    for (const req of keys) {
      const idx = req.url.indexOf(marker);
      if (idx !== -1) {
        const rest = req.url.slice(idx + marker.length);
        const slash = rest.indexOf('/');
        if (slash !== -1) hit.add(rest.slice(slash + 1));
      }
    }
  } catch { /* ignore */ }
  return hit;
}

async function verifyTransformersRepoCached(repo, label, id) {
  if (typeof caches === 'undefined') return;
  try {
    const cached = await listCachedRepoFiles(repo);
    const hasOnnx = [...cached].some((f) => f.endsWith('.onnx'));
    if (!hasOnnx) {
      let hint = 'check storage quota';
      if (typeof navigator !== 'undefined' && typeof navigator.storage?.estimate === 'function') {
        const est = await navigator.storage.estimate().catch(() => null);
        if (est?.quota) {
          hint = `${Math.round((est.usage || 0) / (1024 * 1024))}/${Math.round(est.quota / (1024 * 1024))} MB`;
        }
      }
      postStatus(id, `Cache warn (${label}): model not persisted (${hint})`);
    }
  } catch { /* ignore */ }
}

export function createCombinedProgressTracker() {
  const files = new Map();
  let lastPct = 0;
  let lastOnnxCount = 0;
  return {
    update(ev) {
      const file = String(ev?.file || 'model');
      const loaded = Math.max(0, Number(ev?.loaded) || 0);
      const total = Math.max(0, Number(ev?.total) || 0);
      const rawPct = Number.isFinite(ev?.progress) ? Math.max(0, Math.min(100, Number(ev.progress))) : 0;
      const isOnnx = /\.onnx$/i.test(file) || shortModelFile(file) === 'encoder' || shortModelFile(file) === 'decoder';
      files.set(file, {
        short: shortModelFile(file),
        isOnnx,
        loaded,
        total,
        pct: rawPct,
      });
      // Once any ONNX weight file reports progress, compute aggregate ONLY across ONNX weights
      // so tiny config/tokenizer JSON files reaching 100% early never pin total progress at 100%.
      let onnxCount = 0;
      for (const info of files.values()) {
        if (info.isOnnx) onnxCount += 1;
      }
      if (onnxCount > lastOnnxCount) {
        // New weight file registered (e.g. decoder joined encoder): allow true combined % to recalibrate.
        lastPct = 0;
        lastOnnxCount = onnxCount;
      }
      let sumLoaded = 0;
      let sumTotal = 0;
      let sumPct = 0;
      let count = 0;
      const parts = [];
      for (const info of files.values()) {
        if (onnxCount > 0 && !info.isOnnx) continue;
        count += 1;
        if (info.total > 0) {
          sumLoaded += Math.min(info.loaded, info.total);
          sumTotal += info.total;
        }
        sumPct += info.pct;
        if (info.short && (info.short === 'encoder' || info.short === 'decoder')) {
          parts.push(`${info.short === 'encoder' ? 'enc' : 'dec'} ${Math.round(info.pct)}%`);
        }
      }
      const computed = sumTotal > 0
        ? Math.round((sumLoaded / sumTotal) * 100)
        : Math.round(sumPct / Math.max(1, count));
      lastPct = Math.max(lastPct, Math.min(100, computed));
      return {
        pct: lastPct,
        fileCount: files.size,
        onnxCount,
        detail: parts.length > 1 ? parts.join(' · ') : '',
      };
    },
  };
}

function makeTransformersProgressCb(id, kindTag, label, cachedFiles) {
  const tracker = createCombinedProgressTracker();
  let lastEmit = 0;
  return (ev) => {
    if (ev?.status !== 'progress' || !Number.isFinite(ev.progress)) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const isComplete = ev.progress >= 99.5;
    if (!isComplete && now - lastEmit < 120) return;
    lastEmit = now;
    const agg = tracker.update(ev);
    const allCached = ev.file && cachedFiles.has(ev.file) && agg.fileCount <= cachedFiles.size;
    const detail = agg.detail ? ` (${agg.detail})` : '';
    if (allCached) {
      postStatus(id, `${kindTag} · ${label} (cache) ${agg.pct}%${detail}`);
    } else {
      postStatus(id, `DL · ${label} ${agg.pct}%${detail}`);
    }
  };
}

async function releaseIdlePipelines(keepMap, keepKey) {
  const targets = [
    [asrPromises, keepMap === asrPromises ? keepKey : ''],
    [translatorPromises, keepMap === translatorPromises ? keepKey : ''],
  ];
  for (const [map, skipKey] of targets) {
    for (const [k, prom] of [...map.entries()]) {
      if (k === skipKey) continue;
      map.delete(k);
      try {
        const pipe = await prom.catch(() => null);
        await pipe?.dispose?.();
      } catch { /* ignore */ }
    }
  }
}

function formatWasmLoadError(err, label) {
  const msg = String(err?.message || err || 'load failed');
  if (/Aborted\(\)|out of memory|RangeError: WebAssembly|memory access out of bounds/i.test(msg)) {
    return `${label}: out of WASM memory in this browser (try Opus ES ~114 MB or Chrome). [${msg.slice(0, 48)}]`;
  }
  return msg;
}

async function getAsrPipeline(asrModelId, id) {
  const spec = ASR_REPO_MAP[asrModelId] || ASR_REPO_MAP['whisper-base.en'];
  const key = spec.repo;
  if (!asrPromises.has(key)) {
    const p = (async () => {
      const { pipeline } = await getTransformers(id);
      const cachedFiles = await listCachedRepoFiles(spec.repo);
      postStatus(id, `Loading ASR · ${spec.label}…`);
      const pipe = await pipeline('automatic-speech-recognition', spec.repo, {
        dtype: 'q8',
        progress_callback: makeTransformersProgressCb(id, 'ASR', spec.label, cachedFiles),
      });
      await verifyTransformersRepoCached(spec.repo, spec.label, id);
      return pipe;
    })().catch((err) => {
      asrPromises.delete(key);
      throw new Error(formatWasmLoadError(err, spec.label));
    });
    asrPromises.set(key, p);
  }
  return { spec, pipe: await asrPromises.get(key) };
}

async function getTranslatorPipeline(modelId, id) {
  const spec = TR_REPO_MAP[modelId];
  if (!spec) throw new Error(`Unsupported worker translation model: ${modelId}`);
  const key = spec.repo;
  if (!translatorPromises.has(key)) {
    const p = (async () => {
      if (spec.kind === 'nllb') {
        // Free other ONNX pipelines before allocating NLLB-200 (~600 MB in WASM RAM) to avoid tab OOM crashes.
        postStatus(id, `Freeing idle models before ${spec.label}…`);
        await releaseIdlePipelines(translatorPromises, key);
      }
      const { pipeline } = await getTransformers(id);
      const cachedFiles = await listCachedRepoFiles(spec.repo);
      postStatus(id, `Loading Translate · ${spec.label}…`);
      const pipe = await pipeline('translation', spec.repo, {
        dtype: 'q8',
        progress_callback: makeTransformersProgressCb(id, 'Translate', spec.label, cachedFiles),
      });
      await verifyTransformersRepoCached(spec.repo, spec.label, id);
      return pipe;
    })().catch((err) => {
      translatorPromises.delete(key);
      throw new Error(formatWasmLoadError(err, spec.label));
    });
    translatorPromises.set(key, p);
  }
  return { spec, pipe: await translatorPromises.get(key) };
}

function isNoiseHallucination(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  if (/^(\s*the\s*)+$/i.test(t)) return true;
  if (/^[\s♪♫♬♩.*_\-–—~!?,\uFFFD]+$/u.test(t)) return true;
  if (/^\((music|applause|silence|blank_audio|static)\)$/i.test(t)) return true;
  return false;
}

function cleanAsrText(text) {
  return String(text || '')
    .replace(/[♪♫♬♩\uFFFD]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function handleTranscribeWindow({ id, pcm, startSec = 0, asrModelId = 'tinyasr', sourceLang = 'en', segmentIndex = 0, segmentCount = 1 }) {
  if (asrModelId === 'tinyasr') {
    await handleTranscribeTinyAsr({ id, pcm, startSec, sourceLang, segmentIndex, segmentCount });
    return;
  }
  const samples = pcm instanceof Float32Array ? pcm : new Float32Array(pcm || 0);
  const offsetMs = Math.max(0, Math.round(Number(startSec || 0) * 1000));
  const durMs = Math.max(400, Math.round((samples.length / 16000) * 1000));
  const { spec, pipe } = await getAsrPipeline(asrModelId, id);
  postStatus(id, `Transcribing ${Math.round(offsetMs / 1000)}s…`);

  if (spec.kind === 'moonshine') {
    const out = await pipe(samples);
    const cleaned = cleanAsrText(out?.text || '');
    const cues = [];
    if (cleaned && !isNoiseHallucination(cleaned)) {
      cues.push({
        startMs: offsetMs,
        endMs: offsetMs + durMs,
        text: cleaned,
        sourceLang,
        source: `asr:${asrModelId}`,
      });
    }
    self.postMessage({ type: 'result', id, data: { cues } });
    return;
  }

  const out = await pipe(samples, {
    chunk_length_s: 12,
    stride_length_s: 2,
    return_timestamps: true,
    condition_on_previous_text: false,
    no_repeat_ngram_size: 3,
  });

  const rawChunks = Array.isArray(out?.chunks) && out.chunks.length
    ? out.chunks
    : [{ timestamp: [0, durMs / 1000], text: String(out?.text || '') }];

  const cues = [];
  for (let i = 0; i < rawChunks.length; i++) {
    const ch = rawChunks[i];
    const clean = cleanAsrText(ch?.text || '');
    if (isNoiseHallucination(clean)) continue;
    const ts0 = Number(ch?.timestamp?.[0]);
    const ts1 = Number(ch?.timestamp?.[1]);
    const relStartMs = Number.isFinite(ts0)
      ? Math.max(0, Math.round(ts0 * 1000))
      : (cues.length ? cues[cues.length - 1].endMs - offsetMs : 0);
    const relEndMs = Number.isFinite(ts1) && ts1 > relStartMs / 1000
      ? Math.min(durMs, Math.round(ts1 * 1000))
      : Math.min(durMs, relStartMs + 2500);
    const startMs = offsetMs + relStartMs;
    const endMs = Math.max(startMs + 400, offsetMs + relEndMs);
    cues.push({
      startMs,
      endMs,
      text: clean,
      sourceLang,
      source: `asr:${asrModelId}`,
    });
  }
  self.postMessage({ type: 'result', id, data: { cues } });
}

async function handleTranslateBatch({ id, texts = [], modelId, sourceLang = 'en', targetLang = 'es', batchIndex = 0 }) {
  const { spec, pipe } = await getTranslatorPipeline(modelId, id);
  const src = String(sourceLang || 'en').toLowerCase().split('-')[0];
  const tgt = String(targetLang || 'es').toLowerCase().split('-')[0];
  const batchTag = batchIndex > 0 ? ` batch ${batchIndex}` : '';
  const out = [];
  for (let i = 0; i < texts.length; i++) {
    assertNotCancelled(id);
    const txt = String(texts[i] || '').trim();
    if (!txt) {
      out.push('');
      continue;
    }
    postStatus(id, `Translate · ${spec.label}${batchTag} (${i + 1}/${texts.length})…`);
    let res;
    if (spec.kind === 'opus-romance') {
      res = await pipe(`>>${tgt}<< ${txt}`);
    } else if (spec.kind === 'nllb') {
      res = await pipe(txt, {
        src_lang: NLLB_LANG_MAP[src] || 'eng_Latn',
        tgt_lang: NLLB_LANG_MAP[tgt] || 'spa_Latn',
      });
    } else {
      res = await pipe(txt);
    }
    out.push(String(res?.[0]?.translation_text || '').trim());
    await yieldTurn();
  }
  assertNotCancelled(id);
  self.postMessage({ type: 'result', id, data: { translations: out } });
}

function parseYamnetClassMap(csvText) {
  const lines = String(csvText || '').split(/\r?\n/).slice(1).filter(Boolean);
  const labels = [];
  for (const line of lines) {
    const m = /^(\d+),([^,]+),(.*)$/.exec(line);
    if (!m) continue;
    const idx = Number(m[1]);
    let name = m[3].trim();
    if (name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1).replace(/""/g, '"');
    labels[idx] = name;
  }
  return labels;
}

function cosineSimVec(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na * nb) || 1);
}

function mergeDiarSegments(segments, { minDurSec = 0.4, mergeGapSec = 0.4 } = {}) {
  const speech = (Array.isArray(segments) ? segments : []).filter((s) => s.id !== 0 && (s.end - s.start) >= 0.08);
  const merged = [];
  for (const seg of speech) {
    const prev = merged[merged.length - 1];
    if (prev && prev.id === seg.id && (seg.start - prev.end) <= mergeGapSec) {
      const totalDur = (prev.end - prev.start) + (seg.end - seg.start);
      prev.confidence = +(((prev.confidence * (prev.end - prev.start)) + (seg.confidence * (seg.end - seg.start))) / Math.max(1e-6, totalDur)).toFixed(3);
      prev.end = +seg.end.toFixed(2);
      prev.endSec = prev.end;
    } else {
      merged.push({
        id: seg.id,
        startSec: +seg.start.toFixed(2),
        endSec: +seg.end.toFixed(2),
        start: +seg.start.toFixed(2),
        end: +seg.end.toFixed(2),
        confidence: +Number(seg.confidence || 0).toFixed(3),
      });
    }
  }
  return merged.filter((s) => (s.end - s.start) >= minDurSec);
}

async function getYamnetEngine(id) {
  if (!yamnetEnginePromise) {
    yamnetEnginePromise = (async () => {
      postStatus(id, 'Loading YAMNet (~15 MB)…');
      const [ort, modelBuf, csvBuf] = await Promise.all([
        import(/* @vite-ignore */ ORT_WEB_CDN_URL),
        fetchCachedBinary(YAMNET_MODEL_URL, 'YAMNet ONNX', id, true, MODELS_CACHE_NAME),
        fetchCachedBinary(YAMNET_CLASS_MAP_URL, 'YAMNet labels', id, false, MODELS_CACHE_NAME),
      ]);
      if (ort?.env?.wasm) {
        ort.env.wasm.wasmPaths = `${ORT_WEB_CDN_BASE}/`;
        ort.env.wasm.numThreads = 1; // Keep zero SharedArrayBuffer / COOP / COEP.
      }
      const session = await ort.InferenceSession.create(new Uint8Array(modelBuf), { executionProviders: ['wasm'] });
      const labels = parseYamnetClassMap(new TextDecoder().decode(csvBuf));
      return { ort, session, labels };
    })().catch((err) => {
      yamnetEnginePromise = null;
      throw err;
    });
  }
  return yamnetEnginePromise;
}

async function getDiarizerEngine(id) {
  if (!diarizerEnginePromise) {
    diarizerEnginePromise = (async () => {
      const mod = await loadTransformers(id);
      const { AutoProcessor, AutoModelForAudioFrameClassification, AutoFeatureExtractor, AutoModel } = mod;
      const [segCached, embCached] = await Promise.all([
        listCachedRepoFiles(DIAR_SEG_REPO),
        listCachedRepoFiles(DIAR_EMB_REPO),
      ]);
      postStatus(id, segCached.size ? 'Diar · Pyannote (cache)…' : 'Loading Pyannote (~5.7 MB)…');
      const [processor, segModel] = await Promise.all([
        AutoProcessor.from_pretrained(DIAR_SEG_REPO),
        AutoModelForAudioFrameClassification.from_pretrained(DIAR_SEG_REPO, {
          dtype: 'fp32',
          progress_callback: makeTransformersProgressCb(id, 'CTX', 'Pyannote', segCached),
        }),
      ]);
      assertNotCancelled(id);
      postStatus(id, embCached.size ? 'Diar · WeSpeaker (cache)…' : 'Loading WeSpeaker (~25 MB)…');
      const [embExtractor, embModel] = await Promise.all([
        AutoFeatureExtractor.from_pretrained(DIAR_EMB_REPO),
        AutoModel.from_pretrained(DIAR_EMB_REPO, {
          dtype: 'fp32', // int8 fails on ORT with ConvInteger(10)
          progress_callback: makeTransformersProgressCb(id, 'CTX', 'WeSpeaker', embCached),
        }),
      ]);
      return { processor, segModel, embExtractor, embModel };
    })().catch((err) => {
      diarizerEnginePromise = null;
      throw err;
    });
  }
  return diarizerEnginePromise;
}

async function handleAnalyzeContext({ id, pcm, runEvents = false, runDiarization = false }) {
  const samples = pcm instanceof Float32Array ? pcm : new Float32Array(pcm || 0);
  const events = [];
  const turns = [];
  let speakerCount = 0;

  if (runEvents && samples.length > 0) {
    assertNotCancelled(id);
    const { ort, session, labels } = await getYamnetEngine(id);
    postStatus(id, 'Context · YAMNet events…');
    const tensor = new ort.Tensor('float32', samples, [samples.length]);
    const out = await session.run({ waveform: tensor });
    const scoreTensor = out[session.outputNames[0]];
    const [frames, numClasses] = scoreTensor.dims;
    const data = scoreTensor.data;
    const skipRe = /^(silence|speech|narration|monologue|conversation|male speech|female speech|child speech|inside, small room|inside, large room)/i;
    for (let f = 0; f < frames; f++) {
      const base = f * numClasses;
      let best1 = { idx: -1, score: 0 };
      let best2 = { idx: -1, score: 0 };
      for (let c = 0; c < numClasses; c++) {
        const lbl = labels[c] || '';
        if (!lbl || skipRe.test(lbl)) continue;
        const s = data[base + c];
        if (s > best1.score) {
          best2 = best1;
          best1 = { idx: c, score: s };
        } else if (s > best2.score) {
          best2 = { idx: c, score: s };
        }
      }
      const startSec = +(f * 0.48).toFixed(2);
      const endSec = +(startSec + 0.96).toFixed(2);
      if (best1.score >= 0.25 && best1.idx >= 0) {
        events.push({ startSec, endSec, label: labels[best1.idx], score: +best1.score.toFixed(3) });
      }
      if (best2.score >= 0.30 && best2.idx >= 0) {
        events.push({ startSec, endSec, label: labels[best2.idx], score: +best2.score.toFixed(3) });
      }
    }
    await yieldTurn();
  }

  if (runDiarization && samples.length > 0) {
    assertNotCancelled(id);
    const { processor, segModel, embExtractor, embModel } = await getDiarizerEngine(id);
    postStatus(id, 'Context · Speaker turns…');
    const inputs = await processor(samples);
    const { logits } = await segModel(inputs);
    const rawSegs = processor.post_process_speaker_diarization(logits, samples.length)?.[0] || [];
    const merged = mergeDiarSegments(rawSegs, { minDurSec: 0.4, mergeGapSec: 0.4 });
    assertNotCancelled(id);
    const centroids = [];
    for (let i = 0; i < merged.length; i++) {
      assertNotCancelled(id);
      const seg = merged[i];
      const s0 = Math.max(0, Math.floor(seg.startSec * 16000));
      const s1 = Math.min(samples.length, Math.ceil(seg.endSec * 16000));
      const slice = samples.subarray(s0, s1);
      let speaker = `Voice ${Math.max(0, seg.id - 1)}`;
      if (slice.length >= 4800) {
        postStatus(id, `Context · Voiceprint (${i + 1}/${merged.length})…`);
        const fe = await embExtractor(slice);
        const embOut = await embModel(fe);
        const key = Object.keys(embOut)[0];
        const emb = embOut[key]?.data ? Float32Array.from(embOut[key].data) : null;
        if (emb) {
          let bestIdx = -1;
          let bestSim = -1;
          for (let c = 0; c < centroids.length; c++) {
            const sim = cosineSimVec(emb, centroids[c].vec);
            if (sim > bestSim) {
              bestSim = sim;
              bestIdx = c;
            }
          }
          if (bestIdx >= 0 && bestSim >= 0.45) {
            const cnt = centroids[bestIdx].count;
            const v = centroids[bestIdx].vec;
            for (let k = 0; k < v.length; k++) v[k] = (v[k] * cnt + emb[k]) / (cnt + 1);
            centroids[bestIdx].count = cnt + 1;
            speaker = `Voice ${bestIdx}`;
          } else {
            bestIdx = centroids.length;
            centroids.push({ vec: emb, count: 1 });
            speaker = `Voice ${bestIdx}`;
          }
        }
      }
      turns.push({
        startSec: seg.startSec,
        endSec: seg.endSec,
        speaker,
        confidence: seg.confidence,
      });
      await yieldTurn();
    }
    speakerCount = new Set(turns.map((t) => t.speaker)).size;
  }

  assertNotCancelled(id);
  self.postMessage({ type: 'result', id, data: { events, turns, speakerCount } });
}

if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  self.addEventListener('message', async (ev) => {
    const msg = ev?.data;
    if (!msg || !msg.id) return;
    if (msg.type === 'cancel') {
      cancelledIds.add(msg.id);
      return;
    }
    try {
      if (msg.type === 'transcribe-window') {
        await handleTranscribeWindow(msg);
      } else if (msg.type === 'translate-batch') {
        await handleTranslateBatch(msg);
      } else if (msg.type === 'analyze-context') {
        await handleAnalyzeContext(msg);
      } else {
        throw new Error(`Unknown worker action: ${msg.type}`);
      }
    } catch (err) {
      cancelledIds.delete(msg.id);
      self.postMessage({
        type: 'error',
        id: msg.id,
        aborted: err?.name === 'AbortError',
        message: err?.message || String(err || 'Worker error'),
      });
    }
  });
}
