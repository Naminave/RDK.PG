/**
 * Dedicated ES Module Web Worker for client-side ASR (Telegram TinyASR, Whisper, Moonshine)
 * and ONNX translation (Opus-MT, NLLB-200).
 * Runs completely off the main UI thread so playback and HUD remain responsive.
 */

const TRANSFORMERS_CDN_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.2/+esm';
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
const asrPromises = new Map();
const translatorPromises = new Map();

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

async function fetchCachedBinary(url, label, id, onBytes) {
  let cache = null;
  if (typeof caches !== 'undefined') {
    try { cache = await caches.open(TINYASR_CACHE_NAME); } catch { cache = null; }
  }
  if (cache) {
    const hit = await cache.match(url);
    if (hit && hit.ok) {
      return hit.arrayBuffer();
    }
  }
  const resp = await fetch(url, { credentials: 'omit' });
  if (!resp.ok) throw new Error(`${label} download failed (${resp.status})`);
  const total = Number(resp.headers.get('content-length') || 0);
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const buf = await resp.arrayBuffer();
    if (cache) {
      try { await cache.put(url, new Response(buf)); } catch { /* ignore */ }
    }
    return buf;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    if (total > 0 && onBytes) {
      postStatus(id, `${label} ${Math.min(100, Math.round((loaded / total) * 100))}%`);
    }
  }
  const blob = new Blob(chunks);
  const buf = await blob.arrayBuffer();
  if (cache) {
    try { await cache.put(url, new Response(buf)); } catch { /* ignore */ }
  }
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
      cues.push({ startMs, endMs, text, sourceLang, source });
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

async function handleTranscribeTinyAsr({ id, pcm, startSec = 0, sourceLang = 'en' }) {
  const samples = pcm instanceof Float32Array ? pcm : new Float32Array(pcm || 0);
  const offsetMs = Math.max(0, Math.round(Number(startSec || 0) * 1000));
  const engine = await getTinyAsrEngine(sourceLang, id);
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
      const slice = samples.subarray(off, Math.min(off + chunkLen, total));
      postStatus(id, `ASR · TinyASR ${Math.min(100, Math.round(((off + slice.length) / Math.max(1, total)) * 100))}%`);
      withPcm(slice, (p) => ex.tinyasr_file_push(fPtr, p, slice.length));
      drain();
    }
    ex.tinyasr_file_finish(fPtr);
    drain();
  } finally {
    ex.tinyasr_file_free(fPtr);
  }
  self.postMessage({ type: 'result', id, data: { cues: collected } });
}

async function getAsrPipeline(asrModelId, id) {
  const spec = ASR_REPO_MAP[asrModelId] || ASR_REPO_MAP['whisper-base.en'];
  const key = spec.repo;
  if (!asrPromises.has(key)) {
    const p = (async () => {
      const { pipeline } = await getTransformers(id);
      postStatus(id, `Loading ASR · ${spec.label}…`);
      return pipeline('automatic-speech-recognition', spec.repo, {
        dtype: 'q8',
        progress_callback: (ev) => {
          if (ev?.status === 'progress' && Number.isFinite(ev.progress)) {
            postStatus(id, `ASR · ${spec.label} ${Math.round(ev.progress)}%`);
          }
        },
      });
    })().catch((err) => {
      asrPromises.delete(key);
      throw err;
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
      const { pipeline } = await getTransformers(id);
      postStatus(id, `Loading Translate · ${spec.label}…`);
      return pipeline('translation', spec.repo, {
        dtype: 'q8',
        progress_callback: (ev) => {
          if (ev?.status === 'progress' && Number.isFinite(ev.progress)) {
            postStatus(id, `Translate · ${spec.label} ${Math.round(ev.progress)}%`);
          }
        },
      });
    })().catch((err) => {
      translatorPromises.delete(key);
      throw err;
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

async function handleTranscribeWindow({ id, pcm, startSec = 0, asrModelId = 'tinyasr', sourceLang = 'en' }) {
  if (asrModelId === 'tinyasr') {
    await handleTranscribeTinyAsr({ id, pcm, startSec, sourceLang });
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

async function handleTranslateBatch({ id, texts = [], modelId, sourceLang = 'en', targetLang = 'es' }) {
  const { spec, pipe } = await getTranslatorPipeline(modelId, id);
  const src = String(sourceLang || 'en').toLowerCase().split('-')[0];
  const tgt = String(targetLang || 'es').toLowerCase().split('-')[0];
  const out = [];
  for (let i = 0; i < texts.length; i++) {
    const txt = String(texts[i] || '').trim();
    if (!txt) {
      out.push('');
      continue;
    }
    postStatus(id, `Translating ${i + 1}/${texts.length} (${spec.label})…`);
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
  }
  self.postMessage({ type: 'result', id, data: { translations: out } });
}

if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  self.addEventListener('message', async (ev) => {
    const msg = ev?.data;
    if (!msg || !msg.id) return;
    try {
      if (msg.type === 'transcribe-window') {
        await handleTranscribeWindow(msg);
      } else if (msg.type === 'translate-batch') {
        await handleTranslateBatch(msg);
      } else {
        throw new Error(`Unknown worker action: ${msg.type}`);
      }
    } catch (err) {
      self.postMessage({
        type: 'error',
        id: msg.id,
        message: err?.message || String(err || 'Worker error'),
      });
    }
  });
}
