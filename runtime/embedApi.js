/**
 * RDK.PG v3 Client Embed & Static API Layer.
 * - Zero server/backend required (100% GitHub Pages compatible).
 * - Parses URL query params for embed.html and index.html?embed=1.
 * - Provides HttpRangeFile (File.slice()-compatible HTTP Range reader with fallback).
 * - Provides origin-aware window.postMessage command/event bridge.
 */

const VALID_TYPES = new Set(['auto', '3d', '2d', 'audio', 'video', 'reader']);
const VALID_AUDIO_SOURCES = new Set(['auto', 'sfx', 'xa']);
const VALID_MODES = new Set(['textured', 'flat', 'normals', 'wireframe']);
const VALID_BACKDROPS = new Set(['dark', 'slate', 'light']);
const VALID_RENDERERS = new Set(['webgl2', 'webgpu']);
const VALID_BACKGROUND_MODES = new Set(['opaque', 'translucent', 'transparent']);
const VALID_UI = new Set(['minimal', 'none']);

export const EMBED_MSG_CMD = 'rdk-pg:command';
export const EMBED_MSG_EVENT = 'rdk-pg:event';
export const EMBED_API_VERSION = '3.0.0';

export function isSafeHttpUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  try {
    const u = new URL(urlStr, window.location.href);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

export function normalizeEmbedType(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'scene3d' || v === 'model' || v === 'model3d' || v === 's3d' || v === 'm3d' || v === 'wec') return '3d';
  if (v === 'images2d' || v === 'image' || v === 'img' || v === 'texture' || v === 'tim' || v === 'sprite') return '2d';
  if (v === 'sfx' || v === 'xa' || v === 'wav') return 'audio';
  if (v === 'str' || v === 'bs' || v === 'demo') return 'video';
  if (v === 'transcript' || v === 'plotbook' || v === 'book' || v === 'teleprompter' || v === 'notes') return 'reader';
  return VALID_TYPES.has(v) ? v : 'auto';
}

function normalizeAudioSource(raw) {
  const value = String(raw || 'auto').trim().toLowerCase();
  if (value === 'bso') return 'xa';
  return VALID_AUDIO_SOURCES.has(value) ? value : 'auto';
}

function normalizeBackgroundMode(raw, alphaRaw = '') {
  const value = String(raw || '').trim().toLowerCase();
  if (value === 'none' || value === 'clear') return 'transparent';
  if (value === 'glass') return 'translucent';
  if (VALID_BACKGROUND_MODES.has(value)) return value;
  const alpha = String(alphaRaw || '').trim().toLowerCase();
  if (alpha === '1' || alpha === 'true' || alpha === 'yes') return 'transparent';
  return 'opaque';
}

export function parseEmbedParams(search = window.location.search, hash = window.location.hash) {
  const qs = new URLSearchParams(search || '');
  const presetMatch = (hash || '').match(/^#\/preset\/([^/?#]+)/);

  const rawEmbed = (qs.get('embed') || '').toLowerCase();
  const embed = rawEmbed === '1' || rawEmbed === 'true' || rawEmbed === 'yes';

  const configUrl = qs.get('config') || qs.get('config_url') || '';
  const parserUrl = qs.get('parser') || qs.get('module') || qs.get('parser_url') || '';
  const presetId = qs.get('preset') || (presetMatch ? decodeURIComponent(presetMatch[1]) : '');
  const fileUrlRaw = qs.get('file') || qs.get('src') || '';
  const fileUrl = isSafeHttpUrl(fileUrlRaw) ? new URL(fileUrlRaw, window.location.href).href : '';
  const asset = qs.get('asset') || qs.get('item') || '';
  const type = normalizeEmbedType(qs.get('type') || qs.get('view') || 'auto');
  const board = qs.get('board') || qs.get('boardId') || '';
  const rawTeleprompter = (qs.get('teleprompter') || '').toLowerCase();
  const teleprompter = rawTeleprompter === '1' || rawTeleprompter === 'true' || (qs.get('view') || '').toLowerCase() === 'teleprompter';
  const audioSource = normalizeAudioSource(qs.get('audio') || qs.get('audioSource'));
  const rawAudioTrack = Number(qs.get('track'));
  const audioTrackIndex = Number.isInteger(rawAudioTrack) && rawAudioTrack > 0 ? rawAudioTrack - 1 : 0;

  const rawMode = (qs.get('mode') || '').toLowerCase();
  const mode = VALID_MODES.has(rawMode) ? rawMode : '';

  const rawBg = (qs.get('bg') || qs.get('backdrop') || '').toLowerCase();
  const backdrop = VALID_BACKDROPS.has(rawBg) ? rawBg : '';
  const rawRenderer = (qs.get('renderer') || '').trim().toLowerCase();
  const rendererSpecified = rawRenderer !== '';
  const renderer = VALID_RENDERERS.has(rawRenderer) || rawRenderer === 'webgl'
    ? (rawRenderer === 'webgl' ? 'webgl2' : rawRenderer)
    : 'webgl2';
  const backgroundMode = normalizeBackgroundMode(
    qs.get('background') || qs.get('surface') || qs.get('transparency'),
    qs.get('alpha')
  );
  const rawPip = (qs.get('pip') || '').trim().toLowerCase();
  const pip = rawPip === '1' || rawPip === 'true' || rawPip === 'yes';

  const rawUi = (qs.get('ui') || 'minimal').toLowerCase();
  const ui = VALID_UI.has(rawUi) ? rawUi : 'minimal';

  const rawAutoplay = (qs.get('autoplay') || '').toLowerCase();
  const autoplay = rawAutoplay === '1' || rawAutoplay === 'true';

  const rawOpen = (qs.get('open') || '1').toLowerCase();
  const showOpen = !(rawOpen === '0' || rawOpen === 'false' || rawOpen === 'no');
  const openUrlRaw = qs.get('openUrl') || qs.get('open_url') || '';
  const openUrl = isSafeHttpUrl(openUrlRaw) ? new URL(openUrlRaw, window.location.href).href : '';

  const rawOrigin = qs.get('origin') || qs.get('parentOrigin') || '';
  let allowedOrigin = '';
  if (rawOrigin === '*') {
    allowedOrigin = '*';
  } else if (rawOrigin) {
    try {
      const o = new URL(rawOrigin);
      if (o.protocol === 'https:' || o.protocol === 'http:') allowedOrigin = o.origin;
    } catch {
      allowedOrigin = '';
    }
  }

  const rawExpr = qs.get('expression');
  const parsedExpr = rawExpr !== null && rawExpr !== '' ? Number(rawExpr) : NaN;
  const expression = Number.isInteger(parsedExpr) && parsedExpr >= 0 ? parsedExpr : null;

  const rawExperimental = (qs.get('experimental') || '').trim().toLowerCase();
  const experimental = rawExperimental === '1' || rawExperimental === 'true' || rawExperimental === 'yes';

  return {
    embed,
    presetId,
    configUrl,
    parserUrl,
    fileUrl,
    fileUrlRejected: Boolean(fileUrlRaw && !fileUrl),
    asset,
    type,
    board,
    teleprompter,
    audioSource,
    audioTrackIndex,
    mode,
    backdrop,
    renderer,
    rendererSpecified,
    backgroundMode,
    pip,
    ui,
    showOpen,
    openUrl,
    autoplay,
    expression,
    experimental,
    allowedOrigin,
  };
}

function inferFilenameFromUrl(urlStr, fallback = 'remote.bin') {
  try {
    const u = new URL(urlStr, window.location.href);
    const id = u.searchParams.get('id');
    const seg = u.pathname.split('/').filter(Boolean).pop();
    if (seg && seg.toLowerCase() === 'download' && id) {
      return `remote-${id.slice(0, 8)}.bin`;
    }
    return seg ? decodeURIComponent(seg) : fallback;
  } catch {
    return fallback;
  }
}

function parseFilenameFromContentDisposition(headerVal = '') {
  const m = String(headerVal || '').match(/filename\*?=(?:UTF-8''|")?([^";\r\n]+)/i);
  if (!m) return '';
  try {
    return decodeURIComponent(m[1].replace(/["']/g, '').trim());
  } catch {
    return m[1].replace(/["']/g, '').trim();
  }
}

export function isGoogleDriveHost(urlStr) {
  try {
    const host = new URL(urlStr, window.location.href).hostname.toLowerCase();
    return host === 'drive.google.com' || host.endsWith('.drive.google.com') || host === 'drive.usercontent.google.com';
  } catch {
    return false;
  }
}

function enrichRemoteFetchError(err, urlStr) {
  const msg = String(err?.message || err || '');
  const isNetworkTypeError =
    err?.name === 'TypeError' ||
    /networkerror|failed to fetch|load failed|fetch/i.test(msg);
  if (!isNetworkTypeError) return err;

  if (isGoogleDriveHost(urlStr)) {
    const enriched = new Error(
      'Google Drive blocks cross-site browser fetch() requests (403 on Sec-Fetch-Site: cross-site). ' +
      'Download the .bin and open it via Select file, or host it on a CORS + Range (206) endpoint (e.g. Cloudflare R2).'
    );
    enriched.rdkCode = 'gdrive-blocked';
    return enriched;
  }
  const enriched = new Error(`CORS/Network error fetching ${urlStr}: ${msg}`);
  enriched.rdkCode = 'cors-network';
  return enriched;
}

/**
 * File.slice()-compatible wrapper backed by HTTP Range Requests (206 Partial Content).
 * Allows parsers to read only required ISO9660 sectors from CORS-enabled hosts (e.g. Cloudflare R2, AWS S3)
 * without downloading the entire .bin upfront.
 */
export class HttpRangeFile {
  constructor({ url, name, size, type = 'application/octet-stream', blockSize = 65536, maxCachedBlocks = 96 }) {
    this.url = url;
    this.name = name;
    this.size = size;
    this.type = type;
    this.lastModified = Date.now();
    this.isHttpRange = true;
    this._blockSize = blockSize;
    this._maxCachedBlocks = maxCachedBlocks;
    this._cache = new Map();
    this._inflight = new Map();
  }

  static async open(urlStr, { name = '', signal, maxFullFallbackBytes = 96 * 1024 * 1024 } = {}) {
    if (!isSafeHttpUrl(urlStr)) {
      throw new Error('Remote file URL must use http(s).');
    }
    const resolved = new URL(urlStr, window.location.href).href;
    let filename = name || inferFilenameFromUrl(resolved);

    let size = 0;
    let acceptRanges = '';
    let contentType = 'application/octet-stream';

    // Probe HEAD first for Range support & CORS-safelisted Content-Length
    try {
      const head = await fetch(resolved, { method: 'HEAD', mode: 'cors', credentials: 'omit', signal });
      if (head.ok) {
        size = Number(head.headers.get('content-length')) || 0;
        acceptRanges = (head.headers.get('accept-ranges') || '').toLowerCase();
        contentType = head.headers.get('content-type') || contentType;
        if (!name) {
          const dispName = parseFilenameFromContentDisposition(head.headers.get('content-disposition'));
          if (dispName) filename = dispName;
        }
      }
    } catch {
      // Some hosts block HEAD via CORS; fall back to a 1-byte Range probe or full GET
    }

    if (acceptRanges === 'bytes' && size > 0) {
      return new HttpRangeFile({ url: resolved, name: filename, size, type: contentType });
    }

    // Secondary probe: 1-byte Range GET (works even when Accept-Ranges / Content-Range are hidden by CORS)
    try {
      const probe = await fetch(resolved, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        headers: { Range: 'bytes=0-0' },
        signal,
      });
      if (probe.status === 206) {
        const cr = probe.headers.get('content-range') || '';
        const m = cr.match(/\/(\d+)$/);
        const total = (m ? Number(m[1]) : 0) || size;
        if (total > 0) {
          return new HttpRangeFile({
            url: resolved,
            name: filename,
            size: total,
            type: probe.headers.get('content-type') || contentType,
          });
        }
      }
      if (probe.ok && probe.status === 200) {
        const cl = Number(probe.headers.get('content-length')) || 0;
        if (cl > maxFullFallbackBytes) {
          throw new Error(
            `Remote file (${Math.round(cl / 1048576)} MB) does not support HTTP Range requests (206 Partial Content).`
          );
        }
        const blob = await probe.blob();
        return new File([blob], filename, { type: blob.type || contentType });
      }
    } catch (err) {
      if (err?.message?.includes('HTTP Range')) throw err;
    }

    // Final fallback: full CORS GET
    let res;
    try {
      res = await fetch(resolved, { method: 'GET', mode: 'cors', credentials: 'omit', signal });
    } catch (err) {
      throw enrichRemoteFetchError(err, resolved);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching remote file ${resolved}`);
    const cl = Number(res.headers.get('content-length')) || 0;
    if (cl > maxFullFallbackBytes) {
      throw new Error(`Remote file exceeds fallback limit (${Math.round(maxFullFallbackBytes / 1048576)} MB). Enable HTTP Range (206) + CORS.`);
    }
    const blob = await res.blob();
    return new File([blob], filename, { type: blob.type || contentType });
  }

  async _fetchRange(start, endInclusive) {
    let res;
    try {
      res = await fetch(this.url, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        headers: { Range: `bytes=${start}-${endInclusive}` },
      });
    } catch (err) {
      throw enrichRemoteFetchError(err, this.url);
    }
    if (res.status !== 206 && res.status !== 200) {
      throw new Error(`HTTP ${res.status} reading bytes ${start}-${endInclusive}`);
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (res.status === 200) {
      return buf.subarray(start, endInclusive + 1);
    }
    return buf;
  }

  async _getBlock(blockIdx) {
    if (this._cache.has(blockIdx)) {
      const hit = this._cache.get(blockIdx);
      this._cache.delete(blockIdx);
      this._cache.set(blockIdx, hit);
      return hit;
    }
    if (this._inflight.has(blockIdx)) return this._inflight.get(blockIdx);

    const start = blockIdx * this._blockSize;
    const end = Math.min(this.size - 1, start + this._blockSize - 1);
    const p = this._fetchRange(start, end)
      .then((bytes) => {
        this._inflight.delete(blockIdx);
        this._cache.set(blockIdx, bytes);
        while (this._cache.size > this._maxCachedBlocks) {
          const oldestKey = this._cache.keys().next().value;
          this._cache.delete(oldestKey);
        }
        return bytes;
      })
      .catch((err) => {
        this._inflight.delete(blockIdx);
        throw err;
      });
    this._inflight.set(blockIdx, p);
    return p;
  }

  slice(start = 0, end = this.size, contentType = '') {
    const self = this;
    const s = Math.max(0, Math.min(this.size, Number(start) || 0));
    const e = Math.max(s, Math.min(this.size, Number(end ?? this.size)));
    const len = e - s;
    return {
      size: len,
      type: contentType || this.type,
      async arrayBuffer() {
        if (len <= 0) return new ArrayBuffer(0);
        // Large contiguous reads bypass small block cache
        if (len > self._blockSize * 4) {
          const raw = await self._fetchRange(s, e - 1);
          return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
        }
        const out = new Uint8Array(len);
        let offset = 0;
        let cur = s;
        while (cur < e) {
          const blockIdx = Math.floor(cur / self._blockSize);
          const blockStart = blockIdx * self._blockSize;
          const block = await self._getBlock(blockIdx);
          const localStart = cur - blockStart;
          const take = Math.min(block.length - localStart, e - cur);
          if (take <= 0) break;
          out.set(block.subarray(localStart, localStart + take), offset);
          offset += take;
          cur += take;
        }
        return out.buffer;
      },
      async text() {
        const ab = await this.arrayBuffer();
        return new TextDecoder('utf-8').decode(ab);
      },
      async bytes() {
        return new Uint8Array(await this.arrayBuffer());
      },
    };
  }
}

/**
 * Origin-aware window.postMessage bridge for embedding RDK.PG inside external sites.
 */
export class EmbedApiBridge {
  constructor({ allowedOrigin = '', handlers = {}, targetWindow = null } = {}) {
    this.allowedOrigin = allowedOrigin || '';
    this.handlers = handlers;
    this.targetWindow = targetWindow || (window.parent && window.parent !== window ? window.parent : null);
    this._lastCallerOrigin = '';
    this._bound = (ev) => this._onMessage(ev);
    window.addEventListener('message', this._bound);
  }

  _targetOrigin() {
    if (this.allowedOrigin) return this.allowedOrigin;
    if (this._lastCallerOrigin && this._lastCallerOrigin !== 'null') return this._lastCallerOrigin;
    return '*';
  }

  emit(event, payload = {}, requestId = null) {
    if (!this.targetWindow) return;
    try {
      this.targetWindow.postMessage(
        {
          type: EMBED_MSG_EVENT,
          apiVersion: EMBED_API_VERSION,
          event,
          requestId,
          payload,
        },
        this._targetOrigin()
      );
    } catch {
      // Ignore detached parent frame errors
    }
  }

  async _onMessage(ev) {
    const data = ev?.data;
    if (!data || typeof data !== 'object' || data.type !== EMBED_MSG_CMD) return;

    if (this.allowedOrigin && this.allowedOrigin !== '*' && ev.origin !== this.allowedOrigin) {
      return;
    }
    this._lastCallerOrigin = ev.origin || '';
    if (ev.source && typeof ev.source.postMessage === 'function') {
      this.targetWindow = ev.source;
    }

    const command = String(data.command || '').trim();
    const requestId = data.requestId ?? null;
    const payload = data.payload && typeof data.payload === 'object' ? data.payload : {};

    if (command === 'ping') {
      this.emit('pong', {
        apiVersion: EMBED_API_VERSION,
        commands: Object.keys(this.handlers),
      }, requestId);
      return;
    }

    const fn = this.handlers[command];
    if (typeof fn !== 'function') {
      this.emit('error', { command, message: `Unsupported command "${command}"` }, requestId);
      return;
    }

    try {
      const result = await fn(payload, { origin: ev.origin, requestId });
      if (result !== undefined) {
        this.emit('result', { command, data: result }, requestId);
      }
    } catch (err) {
      this.emit('error', { command, message: err?.message || String(err) }, requestId);
    }
  }

  dispose() {
    window.removeEventListener('message', this._bound);
  }
}

/**
 * Helper to match an asset from buildUnifiedAssetCatalog by id, exact name, or stem.
 */
export function findAssetByQuery(assets, query) {
  if (!Array.isArray(assets) || !assets.length || !query) return null;
  const q = String(query).trim().toLowerCase();
  if (!q) return null;
  return (
    assets.find((a) => String(a.id || '').toLowerCase() === q) ||
    assets.find((a) => String(a.name || '').toLowerCase() === q) ||
    assets.find((a) => String(a.name || '').toLowerCase().replace(/\.[^.]+$/, '') === q) ||
    assets.find((a) => String(a.name || '').toLowerCase().includes(q)) ||
    null
  );
}

/**
 * Builds a deterministic shareable embed.html URL (relative to current deployment).
 */
export function buildEmbedUrl({
  baseUrl = null,
  presetId = '',
  configUrl = '',
  parserUrl = '',
  fileUrl = '',
  asset = '',
  type = 'auto',
  mode = '',
  backdrop = '',
  renderer = 'webgl2',
  ui = 'minimal',
  showOpen = true,
  openUrl = '',
  autoplay = false,
  audioSource = 'auto',
  audioTrackIndex = 0,
  backgroundMode = 'opaque',
  pip = false,
  expression = null,
  experimental = false,
  board = '',
  teleprompter = false,
} = {}) {
  const target = new URL('./embed.html', baseUrl || window.location.href);
  const qs = target.searchParams;
  if (presetId) {
    qs.set('preset', presetId);
  } else {
    if (isSafeHttpUrl(configUrl)) qs.set('config', configUrl);
    if (isSafeHttpUrl(parserUrl)) qs.set('parser', parserUrl);
  }
  if (isSafeHttpUrl(fileUrl)) qs.set('file', fileUrl.trim());
  if (asset) qs.set('asset', String(asset).trim());
  const normType = normalizeEmbedType(type);
  if (normType && normType !== 'auto') qs.set('type', normType);
  if (normType === 'audio') {
    qs.delete('audio');
    qs.delete('track');
    const source = normalizeAudioSource(audioSource);
    if (source !== 'auto') qs.set('audio', source);
    if (Number.isInteger(audioTrackIndex) && audioTrackIndex > 0) {
      qs.set('track', String(audioTrackIndex + 1));
    }
  }
  if (normType === '3d' || normType === 'auto') {
    if (VALID_MODES.has(mode)) qs.set('mode', mode);
    if (VALID_BACKDROPS.has(backdrop)) qs.set('bg', backdrop);
    qs.set('renderer', VALID_RENDERERS.has(renderer) ? renderer : 'webgl2');
    const exprNum = expression !== null && expression !== '' ? Number(expression) : NaN;
    if (Number.isInteger(exprNum) && exprNum >= 0) qs.set('expression', String(exprNum));
  }
  if (normType === 'reader' || normType === 'auto') {
    if (board && String(board).trim()) qs.set('board', String(board).trim());
    if (teleprompter) qs.set('teleprompter', '1');
  }
  if (experimental) qs.set('experimental', '1');
  else qs.delete('experimental');
  const surface = normalizeBackgroundMode(backgroundMode);
  if (surface === 'opaque') {
    qs.delete('background');
    qs.delete('alpha');
  } else {
    qs.set('background', surface);
    qs.set('alpha', 'true');
  }
  if (pip) qs.set('pip', '1');
  else qs.delete('pip');
  if (ui === 'none') qs.set('ui', 'none');
  if (!showOpen) qs.set('open', '0');
  if (showOpen && isSafeHttpUrl(openUrl)) qs.set('openUrl', openUrl.trim());
  if (autoplay && normType === 'audio') qs.set('autoplay', '1');
  return target.href;
}

/**
 * Builds a ready-to-paste HTML iframe snippet for embedding RDK.PG in blogs or external sites.
 */
export function buildIframeSnippet(embedUrl, { title = 'RDK.PG Embed', width = '100%', height = 420 } = {}) {
  const safeUrl = String(embedUrl || '').replace(/"/g, '&quot;');
  const safeTitle = String(title || 'RDK.PG Embed').replace(/"/g, '&quot;');
  return `<iframe src="${safeUrl}" title="${safeTitle}" width="${width}" height="${height}" style="border:0;border-radius:8px;" allow="autoplay; fullscreen" loading="lazy"></iframe>`;
}
