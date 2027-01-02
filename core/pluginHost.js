/**
 * Dynamic cross-repo config & parser host for RDK.PG.
 * Enhanced with RDK Hub security, cache-busted retry, and integrity verification patterns:
 * - Zero eval() / Function().
 * - Strict URL sanitization (blocks embedded credentials, control chars, protocol-relative //).
 * - Optional SHA-256 verification via WebCrypto (integrity.config_sha256 / integrity.parser_sha256).
 * - Cache-busted module retries & soft-reload flags (?_ts= / ?_rdk_retry=).
 */

const DEFAULT_TIMEOUT_MS = 12000;
const PROD_CONFIGS_BASE = 'https://naminave.github.io/RDK.PG.Configs';
const PROD_MODULES_BASE = 'https://naminave.github.io/RDK.PG.Modules';
let _localOriginPromise = null;

async function readCachedText(urlStr) {
  if (typeof caches === 'undefined') return null;
  try {
    const hit = await caches.match(urlStr, { ignoreVary: true });
    if (hit && hit.ok) return await hit.text();
  } catch {
    // Ignore restricted cache contexts
  }
  return null;
}

async function probeLocalJsonSchema(candidates, expectedSchema) {
  for (const rawUrl of candidates) {
    const resolvedUrl = new URL(rawUrl, window.location.href).href;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1800);
        try {
          const res = await fetch(resolvedUrl, { signal: controller.signal, cache: 'no-store' });
          if (res.status >= 502 && res.status <= 504 && attempt === 0) {
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
          if (!res.ok) break;
          const data = await res.json();
          if (data?.schema === expectedSchema) return resolvedUrl;
          break;
        } finally {
          clearTimeout(timer);
        }
      } catch {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 200));
          continue;
        }
        // Offline / server stopped fallback: inspect cached local manifest before giving up
        const cachedText = await readCachedText(resolvedUrl);
        if (cachedText) {
          try {
            const cachedData = JSON.parse(cachedText);
            if (cachedData?.schema === expectedSchema) return resolvedUrl;
          } catch { /* ignore */ }
        }
      }
    }
  }
  return '';
}

export async function detectLocalWorkspaceOrigins({ force = false } = {}) {
  if (typeof window === 'undefined') return null;
  const host = (window.location.hostname || '').toLowerCase();
  const proto = window.location.protocol || '';
  if (host === 'naminave.github.io' || host === 'raw.githubusercontent.com' || (proto !== 'http:' && proto !== 'https:')) {
    return null;
  }
  if (!force && _localOriginPromise) return _localOriginPromise;

  const pending = (async () => {
    const [configsIndexUrl, manifestUrl] = await Promise.all([
      probeLocalJsonSchema(
        ['/RDK.PG.Configs/configs-index.json', '../RDK.PG.Configs/configs-index.json'],
        'rdk-playground-configs-index/v1'
      ),
      probeLocalJsonSchema(
        ['/RDK.PG.Modules/rdk-playground-manifest.json', '../RDK.PG.Modules/rdk-playground-manifest.json'],
        'rdk-playground-parsers-bundle/v1'
      ),
    ]);
    if (!configsIndexUrl && !manifestUrl) {
      if (_localOriginPromise === pending) _localOriginPromise = null;
      return null;
    }
    return {
      configsIndexUrl,
      configsBaseUrl: configsIndexUrl ? configsIndexUrl.replace(/\/configs-index\.json(?:[?#].*)?$/, '') : '',
      manifestUrl,
      parsersBaseUrl: manifestUrl ? manifestUrl.replace(/\/rdk-playground-manifest\.json(?:[?#].*)?$/, '') : '',
    };
  })();
  _localOriginPromise = pending;

  return pending;
}

function rewriteCatalogUrl(urlStr, localOrigins) {
  if (!urlStr || typeof urlStr !== 'string' || !localOrigins) return urlStr;
  const trimmed = urlStr.trim();
  if (localOrigins.configsBaseUrl && trimmed.startsWith(PROD_CONFIGS_BASE)) {
    return `${localOrigins.configsBaseUrl}${trimmed.slice(PROD_CONFIGS_BASE.length)}`;
  }
  if (localOrigins.parsersBaseUrl && trimmed.startsWith(PROD_MODULES_BASE)) {
    return `${localOrigins.parsersBaseUrl}${trimmed.slice(PROD_MODULES_BASE.length)}`;
  }
  return trimmed;
}

function normalizeBaseUrl(raw) {
  const url = new URL(raw, window.location.href);
  if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Modules base URL must be an HTTP(S) URL without credentials.');
  }
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.href.replace(/\/+$/, '');
}

export function sanitizeSafeUrl(raw, { allowRelative = true, maxLen = 2048 } = {}) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!trimmed || trimmed.length > maxLen) return '';
  if (trimmed.startsWith('//')) return '';
  if (allowRelative && (trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../'))) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return '';
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.href;
    }
  } catch {
    return '';
  }
  return '';
}

export async function verifyTextSha256(text, expectedHex) {
  const cleanExpected = String(expectedHex || '').trim().toLowerCase().replace(/^sha256:/, '');
  if (!cleanExpected) return true;
  if (!/^[a-f0-9]{64}$/.test(cleanExpected)) return false;
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('SHA-256 integrity verification is unavailable in this browser context.');
  }
  const data = new TextEncoder().encode(String(text || ''));
  const digest = await crypto.subtle.digest('SHA-256', data);
  const actual = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return actual === cleanExpected;
}

function normalizeEngineMeta(engine) {
  if (typeof engine === 'string' && engine.trim()) {
    return { id: engine.trim(), name: engine.trim(), vendor: '', version: '', kind: '' };
  }
  if (engine && typeof engine === 'object' && !Array.isArray(engine) && typeof engine.id === 'string' && engine.id.trim()) {
    return {
      id: engine.id.trim(),
      name: typeof engine.name === 'string' && engine.name.trim() ? engine.name.trim() : engine.id.trim(),
      vendor: typeof engine.vendor === 'string' ? engine.vendor.trim() : '',
      version: typeof engine.version === 'string' ? engine.version.trim() : '',
      kind: typeof engine.kind === 'string' ? engine.kind.trim() : '',
    };
  }
  return null;
}

export function extractConfigMetadata(cfg) {
  if (!cfg || typeof cfg !== 'object') return {};
  return {
    schema_version: Number.isInteger(cfg.schema_version) ? cfg.schema_version : 3,
    experimental: cfg.experimental === true,
    runtime: typeof cfg.runtime === 'string' && cfg.runtime.trim() ? cfg.runtime.trim() : 'js-esm',
    platform: typeof cfg.platform === 'string' ? cfg.platform.trim() : '',
    title: typeof cfg.title === 'string' ? cfg.title.trim() : '',
    description: typeof cfg.description === 'string' ? cfg.description.trim() : '',
    developer: typeof cfg.developer === 'string' ? cfg.developer.trim() : '',
    publisher: typeof cfg.publisher === 'string' ? cfg.publisher.trim() : '',
    engine: normalizeEngineMeta(cfg.engine),
    middleware: Array.isArray(cfg.middleware) ? cfg.middleware.map((m) => String(m || '').trim()).filter(Boolean) : [],
    author: typeof cfg.author === 'string' ? cfg.author.trim() : '',
    version: typeof cfg.version === 'string' ? cfg.version.trim() : '',
    cover_url: sanitizeSafeUrl(cfg.cover_url || cfg.backdrop_url || cfg.icon_url || '', { allowRelative: false }),
    tags: Array.isArray(cfg.tags) ? cfg.tags.map((t) => String(t || '').trim()).filter(Boolean) : [],
    integrity: cfg.integrity && typeof cfg.integrity === 'object' ? cfg.integrity : null,
    compatibility: cfg.compatibility && typeof cfg.compatibility === 'object' ? cfg.compatibility : null,
    embed_defaults: cfg.embed_defaults && typeof cfg.embed_defaults === 'object' ? cfg.embed_defaults : null,
    play_plot_role: cfg.play_plot_role && typeof cfg.play_plot_role === 'object' ? cfg.play_plot_role : null,
    plotsuite: cfg.plotsuite && typeof cfg.plotsuite === 'object' ? cfg.plotsuite : null,
    editions: cfg.editions && typeof cfg.editions === 'object' && !Array.isArray(cfg.editions) ? cfg.editions : null,
    cli: cfg.cli && typeof cfg.cli === 'object' ? cfg.cli : null,
    sources: Array.isArray(cfg.sources) ? cfg.sources : [],
  };
}

export function validateGameConfig(cfg) {
  const errors = [];
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    return { ok: false, errors: ['Config must be a JSON object.'] };
  }
  if (cfg.schema !== 'rdk-playground-config/v3') {
    errors.push(`Unsupported schema "${cfg.schema}" (expected "rdk-playground-config/v3").`);
  }
  if (!Number.isInteger(cfg.schema_version) || cfg.schema_version !== 3) {
    errors.push('schema_version must be 3 (v1 and v2 were retired).');
  }
  for (const key of ['game_id', 'title', 'platform', 'parser_id']) {
    if (typeof cfg[key] !== 'string' || !cfg[key].trim()) {
      errors.push(`Missing or invalid string field: ${key}`);
    }
  }
  if (cfg.experimental !== undefined && typeof cfg.experimental !== 'boolean') {
    errors.push('experimental must be a boolean.');
  }
  const allowedPlatforms = ['psx', 'mips', 'generic', 'plotsuite'];
  if (typeof cfg.platform === 'string' && cfg.platform.trim() && !allowedPlatforms.includes(cfg.platform.trim())) {
    errors.push(`Unsupported platform "${cfg.platform}" (expected ${allowedPlatforms.join(', ')}).`);
  }
  if (cfg.compatibility !== undefined) {
    if (!cfg.compatibility || typeof cfg.compatibility !== 'object' || Array.isArray(cfg.compatibility)) {
      errors.push('compatibility must be an object.');
    } else {
      for (const key of ['parser_api_version', 'playground_api_version']) {
        const minimum = key === 'playground_api_version' ? 2 : 1;
        if (!Number.isInteger(cfg.compatibility[key]) || cfg.compatibility[key] < minimum) {
          errors.push(`compatibility.${key} must be an integer >= ${minimum}.`);
        }
      }
    }
  }
  const isDiscPlatform = cfg.platform === 'psx' || cfg.platform === 'mips';
  if (cfg.regions === undefined) {
    if (isDiscPlatform) errors.push('regions must be a non-empty object.');
  } else if (!cfg.regions || typeof cfg.regions !== 'object' || Array.isArray(cfg.regions) || (isDiscPlatform && Object.keys(cfg.regions).length === 0)) {
    errors.push('regions must be a non-empty object.');
  } else {
    for (const [regionName, region] of Object.entries(cfg.regions)) {
      if (!region || typeof region !== 'object' || Array.isArray(region)) {
        errors.push(`regions.${regionName} must be an object.`);
        continue;
      }
      if (isDiscPlatform && (typeof region.exe !== 'string' || !region.exe.trim())) {
        errors.push(`regions.${regionName}.exe must be a non-empty string.`);
      }
      if (region.resource_lba !== undefined && (!Number.isInteger(region.resource_lba) || region.resource_lba < 0)) {
        errors.push(`regions.${regionName}.resource_lba must be a non-negative integer.`);
      }
      if (region.resource_entries !== undefined && (!Number.isInteger(region.resource_entries) || region.resource_entries < 1)) {
        errors.push(`regions.${regionName}.resource_entries must be a positive integer.`);
      }
      if (region.overlay_load_vma !== undefined && (typeof region.overlay_load_vma !== 'string' || !/^0x[0-9a-f]+$/i.test(region.overlay_load_vma))) {
        errors.push(`regions.${regionName}.overlay_load_vma must be a hexadecimal address string.`);
      }
    }
  }
  if (cfg.builds !== undefined) {
    if (!cfg.builds || typeof cfg.builds !== 'object' || Array.isArray(cfg.builds) || Object.keys(cfg.builds).length === 0) {
      errors.push('builds must be a non-empty object when declared.');
    } else {
      for (const [buildId, build] of Object.entries(cfg.builds)) {
        const prefix = `builds.${buildId}`;
        if (!build || typeof build !== 'object' || Array.isArray(build)) {
          errors.push(`${prefix} must be an object.`);
          continue;
        }
        if (typeof build.build_type !== 'string' || !build.build_type.trim()) {
          errors.push(`${prefix}.build_type must be a non-empty string.`);
        }
        const identity = build.identity;
        if (!identity || typeof identity !== 'object' || Array.isArray(identity)) {
          errors.push(`${prefix}.identity must be an object.`);
        } else {
          for (const key of ['exe', 'volume_id']) {
            if (typeof identity[key] !== 'string' || !identity[key].trim()) {
              errors.push(`${prefix}.identity.${key} must be a non-empty string.`);
            }
          }
          if (identity.resource_lba !== undefined && (!Number.isInteger(identity.resource_lba) || identity.resource_lba < 0)) {
            errors.push(`${prefix}.identity.resource_lba must be a non-negative integer.`);
          }
          if (identity.resource_entries !== undefined && (!Number.isInteger(identity.resource_entries) || identity.resource_entries < 1)) {
            errors.push(`${prefix}.identity.resource_entries must be a positive integer.`);
          }
        }
        if (build.overlay_load_vma !== undefined && (typeof build.overlay_load_vma !== 'string' || !/^0x[0-9a-f]+$/i.test(build.overlay_load_vma))) {
          errors.push(`${prefix}.overlay_load_vma must be a hexadecimal address string.`);
        }
        if (build.overlay_load_vma_source !== undefined &&
            (typeof build.overlay_load_vma_source !== 'string' || !build.overlay_load_vma_source.trim())) {
          errors.push(`${prefix}.overlay_load_vma_source must be a non-empty string.`);
        }
      }
    }
  }
  if (cfg.engine !== undefined) {
    if (typeof cfg.engine === 'string') {
      if (!cfg.engine.trim()) errors.push('engine must be a non-empty string or object with non-empty id.');
    } else if (!cfg.engine || typeof cfg.engine !== 'object' || Array.isArray(cfg.engine) || typeof cfg.engine.id !== 'string' || !cfg.engine.id.trim()) {
      errors.push('engine must be a non-empty string or object with non-empty id.');
    }
  }
  if (cfg.middleware !== undefined && (!Array.isArray(cfg.middleware) || cfg.middleware.some((m) => typeof m !== 'string' || !m.trim()))) {
    errors.push('middleware must be an array of non-empty strings.');
  }
  if (cfg.editions !== undefined && (!cfg.editions || typeof cfg.editions !== 'object' || Array.isArray(cfg.editions) || Object.keys(cfg.editions).length === 0)) {
    errors.push('editions must be a non-empty object when declared.');
  }
  if (cfg.plotsuite !== undefined && (!cfg.plotsuite || typeof cfg.plotsuite !== 'object' || Array.isArray(cfg.plotsuite))) {
    errors.push('plotsuite must be an object.');
  }
  return { ok: errors.length === 0, errors };
}

export function resolveRouteParams() {
  const qs = new URLSearchParams(window.location.search);
  const hash = window.location.hash || '';
  const presetMatch = hash.match(/^#\/preset\/([^/?#]+)/);
  return {
    configUrl: qs.get('config') || qs.get('config_url') || '',
    parserUrl: qs.get('parser') || qs.get('module') || qs.get('parser_url') || '',
    presetId: qs.get('preset') || (presetMatch ? decodeURIComponent(presetMatch[1]) : ''),
  };
}

function assertSafeHttpOrRelativeUrl(urlStr, label) {
  const safe = sanitizeSafeUrl(urlStr, { allowRelative: true });
  if (!safe) {
    throw new Error(`${label} is invalid or contains disallowed syntax.`);
  }
  const resolved = new URL(safe, window.location.href);
  if (resolved.username || resolved.password) {
    throw new Error(`${label} must not embed credentials.`);
  }
  if (!['https:', 'http:'].includes(resolved.protocol)) {
    throw new Error(`${label} must use http(s) URL (got ${resolved.protocol}).`);
  }
  return resolved;
}

function withCacheBust(urlObj, param = '_ts') {
  const next = new URL(urlObj.href);
  next.searchParams.set(param, String(Date.now()));
  return next;
}

export async function fetchJsonWithTimeout(
  urlStr,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  { cacheBust = false, expectedSha256 = '', retries = 2 } = {}
) {
  const baseUrl = assertSafeHttpOrRelativeUrl(urlStr, 'Config URL');
  const maxAttempts = Math.max(1, (retries | 0) + 1);
  let lastErr = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const fetchUrl = (cacheBust || attempt > 0) ? withCacheBust(baseUrl, attempt > 0 ? '_rdk_retry' : '_ts') : baseUrl;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(fetchUrl.href, { signal: controller.signal, cache: 'no-store' });
      if (res.status >= 502 && res.status <= 504 && attempt + 1 < maxAttempts) {
        lastErr = new Error(`HTTP ${res.status} fetching ${baseUrl.href}`);
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${baseUrl.href}`);
      const text = await res.text();
      if (expectedSha256) {
        const validHash = await verifyTextSha256(text, expectedSha256);
        if (!validHash) {
          throw new Error(`SHA-256 integrity verification failed for ${baseUrl.href}`);
        }
      }
      return { url: baseUrl.href, data: JSON.parse(text) };
    } catch (err) {
      if (err.name === 'AbortError') {
        lastErr = new Error(`Timed out after ${timeoutMs}ms fetching ${baseUrl.href}`);
        if (attempt + 1 < maxAttempts) continue;
        const cachedText = await readCachedText(baseUrl.href);
        if (cachedText !== null) {
          const validCached = !expectedSha256 || await verifyTextSha256(cachedText, expectedSha256);
          if (validCached) return { url: baseUrl.href, data: JSON.parse(cachedText), fromCache: true };
        }
        throw lastErr;
      }
      if (err.message?.includes('SHA-256')) {
        lastErr = err;
        if (attempt + 1 < maxAttempts) {
          await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
          continue;
        }
        throw err;
      }
      lastErr = err;
      if (attempt + 1 < maxAttempts && !/^HTTP 4\d\d\b/.test(err.message || '')) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        continue;
      }
      if (!/^HTTP 4\d\d\b/.test(err.message || '')) {
        const cachedText = await readCachedText(baseUrl.href);
        if (cachedText !== null) {
          const validCached = !expectedSha256 || await verifyTextSha256(cachedText, expectedSha256);
          if (validCached) return { url: baseUrl.href, data: JSON.parse(cachedText), fromCache: true };
        }
      }
      throw new Error(`CORS/Network error fetching ${baseUrl.href}: ${err.message}`);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`CORS/Network error fetching ${baseUrl.href}: ${lastErr?.message || 'request failed'}`);
}

export async function importParserModule(
  urlStr,
  expectedParserId = '',
  { cacheBust = false, expectedSha256 = '' } = {}
) {
  const baseUrl = assertSafeHttpOrRelativeUrl(urlStr, 'Parser URL');
  if (baseUrl.hostname === 'raw.githubusercontent.com') {
    throw new Error(
      'raw.githubusercontent.com serves JavaScript as text/plain, which browsers block for ES import(). ' +
      'Host the parser bundle on GitHub Pages (*.github.io), Cloudflare R2/Pages, or a local HTTP server.'
    );
  }

  let mod;
  const firstImportUrl = cacheBust ? withCacheBust(baseUrl, '_ts').href : baseUrl.href;
  const importUrls = [...new Set([firstImportUrl, withCacheBust(baseUrl, '_rdk_retry').href])];
  let lastErr = null;
  for (const importUrl of importUrls) {
    try {
      if (expectedSha256) {
        let code = null;
        try {
          const res = await fetch(importUrl, { cache: 'no-store' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          code = await res.text();
        } catch (fetchErr) {
          code = await readCachedText(baseUrl.href);
          if (code === null) throw fetchErr;
        }
        if (!(await verifyTextSha256(code, expectedSha256))) {
          throw new Error(`SHA-256 integrity verification failed for parser ${baseUrl.href}`);
        }
      }
      mod = await import(/* @vite-ignore */ importUrl);
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!mod && !lastErr?.message?.includes('SHA-256') && importUrls[0] !== baseUrl.href) {
    try {
      mod = await import(/* @vite-ignore */ baseUrl.href);
    } catch (fallbackErr) {
      lastErr = fallbackErr;
    }
  }
  if (!mod) {
    if (lastErr?.message?.includes('SHA-256')) throw lastErr;
    throw new Error(
      `Failed to import parser module ${baseUrl.href} (check CORS & MIME type): ${lastErr?.message || 'unknown error'}`
    );
  }

  const candidates = [mod.default, ...Object.values(mod)].filter(
    (v) => v && typeof v === 'object' && typeof v.id === 'string' && typeof v.canMount === 'function' && typeof v.mount === 'function'
  );
  if (candidates.length === 0) {
    throw new Error(`Parser module ${baseUrl.href} does not export a valid { id, canMount, mount } plugin.`);
  }
  const plugin = (expectedParserId && candidates.find((c) => c.id === expectedParserId)) || candidates[0];
  if (expectedParserId && plugin.id !== expectedParserId) {
    throw new Error(`Parser id mismatch: config requires "${expectedParserId}", module exported "${plugin.id}".`);
  }
  return { url: baseUrl.href, plugin };
}

export async function loadPresetsCatalog(url = './presets.json', { cacheBust = false } = {}) {
  try {
    const [{ data }, localOrigins] = await Promise.all([
      fetchJsonWithTimeout(url, 6000, { cacheBust }),
      detectLocalWorkspaceOrigins({ force: cacheBust }),
    ]);
    const configsIndexUrl = rewriteCatalogUrl(
      typeof data?.configs_index_url === 'string' ? data.configs_index_url : '',
      localOrigins
    );
    const parsersBaseUrl = rewriteCatalogUrl(
      typeof data?.parsers_base_url === 'string' ? data.parsers_base_url : '',
      localOrigins
    );
    const presets = (Array.isArray(data?.presets) ? data.presets : []).map((preset) => ({
      ...preset,
      config_url: rewriteCatalogUrl(preset?.config_url || '', localOrigins),
      parser_url: rewriteCatalogUrl(preset?.parser_url || '', localOrigins),
    }));
    return {
      configsIndexUrl: configsIndexUrl || localOrigins?.configsIndexUrl || '',
      parsersBaseUrl: parsersBaseUrl || localOrigins?.parsersBaseUrl || '',
      presets,
      usingLocalWorkspace: Boolean(localOrigins),
    };
  } catch {
    const localOrigins = await detectLocalWorkspaceOrigins().catch(() => null);
    return {
      configsIndexUrl: localOrigins?.configsIndexUrl || '',
      parsersBaseUrl: localOrigins?.parsersBaseUrl || '',
      presets: [],
      usingLocalWorkspace: Boolean(localOrigins),
    };
  }
}

export async function loadPresets(url = './presets.json') {
  const cat = await loadPresetsCatalog(url);
  return cat.presets;
}

export async function loadCompatibilityCatalog(
  configsIndexUrl,
  parsersBaseUrl = '',
  { cacheBust = false } = {}
) {
  const localOrigins = await detectLocalWorkspaceOrigins({ force: cacheBust });
  const effectiveConfigsIndexUrl = rewriteCatalogUrl(configsIndexUrl || '', localOrigins) || localOrigins?.configsIndexUrl || '';
  const result = {
    configsIndexUrl: effectiveConfigsIndexUrl,
    configsSchemaVersion: null,
    manifestUrl: '',
    manifestSchemaVersion: null,
    games: [],
    parsers: [],
    configsError: '',
    parsersError: '',
  };

  let effectiveParsersBase = rewriteCatalogUrl((parsersBaseUrl || '').replace(/\/+$/, ''), localOrigins);
  if (!effectiveParsersBase && localOrigins?.parsersBaseUrl) {
    effectiveParsersBase = localOrigins.parsersBaseUrl;
  }
  const tasks = [];

  if (effectiveConfigsIndexUrl) {
    tasks.push(
      fetchJsonWithTimeout(effectiveConfigsIndexUrl, 8000, { cacheBust }).then(({ url, data }) => {
        result.configsIndexUrl = url;
        result.configsSchemaVersion = Number.isInteger(data?.schema_version) ? data.schema_version : 3;
        if (!effectiveParsersBase && typeof data?.parsers_base_url === 'string') {
          effectiveParsersBase = rewriteCatalogUrl(data.parsers_base_url.replace(/\/+$/, ''), localOrigins);
        }
        const games = Array.isArray(data?.games) ? data.games : [];
        result.games = games.map((g) => ({
          game_id: String(g?.game_id || ''),
          title: String(g?.title || g?.game_id || '—'),
          platform: String(g?.platform || '—'),
          parser_id: String(g?.parser_id || ''),
          parser_url: rewriteCatalogUrl(typeof g?.parser_url === 'string' ? g.parser_url : '', localOrigins),
          config_url: g?.config_path ? new URL(g.config_path, url).href : '',
          readme_url: g?.readme_path ? new URL(g.readme_path, url).href : '',
          regions: g?.regions && typeof g.regions === 'object' ? g.regions : {},
          schema_version: Number.isInteger(g?.schema_version) ? g.schema_version : 3,
          runtime: typeof g?.runtime === 'string' && g.runtime.trim() ? g.runtime.trim() : 'js-esm',
          description: typeof g?.description === 'string' ? g.description.trim() : '',
          developer: typeof g?.developer === 'string' ? g.developer.trim() : '',
          publisher: typeof g?.publisher === 'string' ? g.publisher.trim() : '',
          engine: normalizeEngineMeta(g?.engine),
          middleware: Array.isArray(g?.middleware) ? g.middleware.map((m) => String(m || '').trim()).filter(Boolean) : [],
          author: typeof g?.author === 'string' ? g.author.trim() : '',
          version: typeof g?.version === 'string' ? g.version.trim() : '',
          compatibility: g?.compatibility && typeof g.compatibility === 'object' ? g.compatibility : null,
          experimental: g?.experimental === true,
          experimental_ui: g?.experimental_ui === true,
          play_plot_role: g?.play_plot_role && typeof g.play_plot_role === 'object' ? g.play_plot_role : null,
          editions: g?.editions && typeof g.editions === 'object' ? g.editions : null,
          plotsuite: g?.plotsuite && typeof g.plotsuite === 'object' ? g.plotsuite : null,
          cli: g?.cli && typeof g.cli === 'object' ? g.cli : null,
          revisions: Array.isArray(g?.revisions) ? g.revisions : [],
          compatible_revisions: Array.isArray(g?.compatible_revisions) ? g.compatible_revisions : [],
          tags: Array.isArray(g?.tags) ? g.tags.map((tag) => String(tag || '').trim()).filter(Boolean) : [],
          embed_defaults: g?.embed_defaults && typeof g.embed_defaults === 'object' ? g.embed_defaults : null,
          integrity: g?.integrity && typeof g.integrity === 'object' ? g.integrity : null,
        }));
      }).catch((err) => {
        result.configsError = err.message || String(err);
      })
    );
  } else {
    result.configsError = 'No configs_index_url configured.';
  }

  await Promise.all(tasks);

  if (effectiveParsersBase) {
    const manifestUrl = `${effectiveParsersBase}/rdk-playground-manifest.json`;
    result.manifestUrl = manifestUrl;
    try {
      const { url, data } = await fetchJsonWithTimeout(manifestUrl, 8000, { cacheBust });
      result.manifestUrl = url;
      result.manifestSchemaVersion = Number.isInteger(data?.schema_version) ? data.schema_version : 3;
      const parsers = Array.isArray(data?.parsers) ? data.parsers : [];
      result.parsers = parsers.map((p) => ({
        id: String(p?.id || ''),
        platform: String(p?.platform || '—'),
        version: String(p?.version || '—'),
        role: String(p?.role || 'play+plot'),
        api_version: Number.isInteger(p?.api_version) ? p.api_version : null,
        supported_playground_api_versions: Array.isArray(p?.supported_playground_api_versions)
          ? p.supported_playground_api_versions.filter(Number.isInteger)
          : [],
        module: String(p?.module || ''),
        module_url: p?.module ? new URL(p.module, url).href : '',
        runtime: String(p?.runtime || 'js-esm'),
        sha256: typeof p?.sha256 === 'string' ? p.sha256.trim().toLowerCase() : '',
        capabilities: Array.isArray(p?.capabilities) ? p.capabilities.map((c) => String(c || '').trim()).filter(Boolean) : [],
        experimental: p?.experimental === true,
        experimental_ui: p?.experimental_ui === true,
      }));
    } catch (err) {
      result.parsersError = err.message || String(err);
    }
  } else {
    result.parsersError = 'No parsers_base_url configured.';
  }

  return result;
}

export function selectCompatibleConfigRevision(game, parsers, playgroundManifest) {
  const revisions = Array.isArray(game?.revisions) ? [...game.revisions].reverse() : [];
  const tested = Array.isArray(game?.compatible_revisions) ? game.compatible_revisions : [];
  for (const revision of revisions) {
    const parser = parsers.find((entry) => entry.id === revision.parser_id);
    if (!parser) continue;
    const proof = tested.find((entry) =>
      entry.version === revision.version &&
      entry.config_sha256 === revision.integrity?.config_sha256 &&
      entry.parser_id === parser.id &&
      entry.parser_version === parser.version &&
      entry.parser_sha256 === parser.sha256 &&
      entry.parser_api_version === parser.api_version &&
      entry.playground_version === playgroundManifest?.version &&
      entry.playground_api_version === playgroundManifest?.playground_api_version &&
      parser.supported_playground_api_versions?.includes(playgroundManifest?.playground_api_version)
    );
    if (proof) return { revision, parser, proof };
  }
  return null;
}

/**
 * Lightweight ISO9660 Mode2/2352 probe that reads ONLY PVD + root dir + SYSTEM.CNF
 * to detect a PS1 disc's boot EXE ID (e.g. "SLUS_011.91", "SLES_031.81") before
 * any game config or parser plugin is loaded.
 */
export async function detectPsxBootExe(file) {
  if (!file || file.size < 2352 * 32) return null;
  const SECTOR_RAW = 2352, USER_OFF = 24, USER_SZ = 2048;
  const readUser = async (lba, size) => {
    const nSec = Math.ceil(size / USER_SZ);
    const raw = new Uint8Array(await file.slice(lba * SECTOR_RAW, (lba + nSec) * SECTOR_RAW).arrayBuffer());
    const out = new Uint8Array(size);
    let written = 0;
    for (let i = 0; i < nSec; i++) {
      const take = Math.min(USER_SZ, size - written);
      out.set(raw.subarray(i * SECTOR_RAW + USER_OFF, i * SECTOR_RAW + USER_OFF + take), written);
      written += take;
    }
    return out;
  };
  const pvd = await readUser(16, 2048);
  if (String.fromCharCode(...pvd.subarray(1, 6)) !== 'CD001') return null;
  const dvPvd = new DataView(pvd.buffer, pvd.byteOffset, pvd.byteLength);
  const rootLba = dvPvd.getUint32(158, true), rootSz = dvPvd.getUint32(166, true);
  const rdir = await readUser(rootLba, rootSz);
  const dvDir = new DataView(rdir.buffer, rdir.byteOffset, rdir.byteLength);
  const files = new Map();
  let pos = 0;
  while (pos < rdir.length && rdir[pos] !== 0) {
    const rlen = rdir[pos];
    const lba = dvDir.getUint32(pos + 2, true), sz = dvDir.getUint32(pos + 10, true);
    const flen = rdir[pos + 32];
    const name = String.fromCharCode(...rdir.subarray(pos + 33, pos + 33 + flen)).split(';')[0].toUpperCase();
    if (name && name !== '\x00' && name !== '\x01') files.set(name, { lba, size: sz });
    pos += rlen;
  }
  if (files.has('SYSTEM.CNF')) {
    const ci = files.get('SYSTEM.CNF');
    const txt = new TextDecoder('ascii').decode(await readUser(ci.lba, ci.size));
    const m = txt.match(/BOOT\s*=\s*cdrom:\\?([^;\r\n]+)/i);
    if (m) return m[1].trim().toUpperCase();
  }
  for (const k of files.keys()) {
    if (/^(SLUS|SLES|SCUS|SCES|SLPS|SCPS)_/.test(k)) return k;
  }
  return null;
}

function isJsonOrPlotSuiteFile(file) {
  if (!file) return false;
  if (typeof file === 'object' && !file.name && (file.project || file.transcripts || file.boards || file.tokens)) {
    return true;
  }
  const name = String(file.name || '').toLowerCase();
  const type = String(file.type || '').toLowerCase();
  return type.includes('json') || /\.(?:plotbook|plottranscript|plottheme)?\.json$/i.test(name);
}

function findPlotSuiteCatalogMatch(file, index, parsersBase = '') {
  const games = Array.isArray(index?.games) ? index.games.filter((g) => g?.platform === 'plotsuite') : [];
  if (!games.length) return null;
  const fname = String(file?.name || '').toLowerCase();
  let matched = games.find((g) => {
    const id = String(g.game_id || '').toLowerCase();
    if (id && fname.includes(id)) return true;
    const editions = g.editions && typeof g.editions === 'object' ? Object.values(g.editions) : [];
    return editions.some((ed) => ed?.entry && fname === String(ed.entry).toLowerCase());
  });
  if (!matched) {
    matched = games.find((g) => g.game_id === 'la_ultima_niebla') || games[0];
  }
  return {
    exe: fname.endsWith('.plottranscript.json')
      ? 'PLOTTRANSCRIPT'
      : fname.endsWith('.plottheme.json')
        ? 'PLOTTHEME'
        : 'PLOTBOOK',
    entry: {
      game_id: matched.game_id,
      config_path: matched.config_path || `./plotsuite/${matched.game_id}/config.json`,
      parser_id: matched.parser_id || 'plotsuite-universal',
      parser_url: matched.parser_url || (parsersBase ? `${parsersBase.replace(/\/+$/, '')}/plotsuite/index.js` : ''),
    },
    gameMeta: matched,
  };
}

function isStandalonePlotSuiteFile(file) {
  const name = String(file?.name || '').toLowerCase();
  if (/\.(?:plotbook|plottranscript)\.json$/i.test(name)) return true;
  return Boolean(
    file && typeof file === 'object' && !name &&
    (file.project || file.transcripts || file.boards || file.tokens)
  );
}

async function resolveStandalonePlotSuiteFile(file, parsersBaseUrl, cacheBust, allowExperimental) {
  const modulesBase = normalizeBaseUrl(parsersBaseUrl || PROD_MODULES_BASE);
  const [{ data: parserManifest }, { data: playgroundManifest }] = await Promise.all([
    fetchJsonWithTimeout(`${modulesBase}/rdk-playground-manifest.json`, DEFAULT_TIMEOUT_MS, { cacheBust }),
    fetchJsonWithTimeout(new URL('./rdk-pg-modules.json', window.location.href).href, DEFAULT_TIMEOUT_MS, { cacheBust }),
  ]);
  const parser = (Array.isArray(parserManifest.parsers) ? parserManifest.parsers : [])
    .find((item) => item?.id === 'plotsuite-universal' && item?.platform === 'plotsuite');
  if (!parser) throw new Error('The Modules bundle does not provide the PLOTSuite transcript parser.');
  if (parser.experimental === true && !allowExperimental) {
    throw new Error('The selected parser is marked experimental. Enable experimental modules and configs to load it.');
  }
  if (!Number.isInteger(parser.api_version) || parser.api_version < 1 ||
      typeof parser.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(parser.sha256)) {
    throw new Error('The PLOTSuite parser manifest entry is incomplete.');
  }
  const playgroundApiVersion = playgroundManifest?.playground_api_version;
  if (!Number.isInteger(playgroundApiVersion) ||
      !Array.isArray(parser.supported_playground_api_versions) ||
      !parser.supported_playground_api_versions.includes(playgroundApiVersion)) {
    throw new Error('The PLOTSuite parser is not compatible with this PlayGround version.');
  }
  const supportedConfigVersions = Array.isArray(parser.supported_config_versions)
    ? parser.supported_config_versions
    : [];
  const schemaVersion = supportedConfigVersions.includes(3) ? 3 : null;
  if (!schemaVersion) throw new Error('The PLOTSuite parser does not support config schema v3.');
  if (typeof parser.module !== 'string' || !parser.module.trim()) {
    throw new Error('The PLOTSuite parser manifest entry has no module URL.');
  }

  const fileName = String(file?.name || '');
  const title = fileName
    .replace(/\.(?:plotbook|plottranscript)\.json$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim() || 'PLOTSuite transcript';
  const configObject = {
    schema: 'rdk-playground-config/v3',
    schema_version: schemaVersion,
    game_id: 'plotsuite-file-import',
    title,
    platform: 'plotsuite',
    parser_id: parser.id,
    runtime: parser.runtime || 'js-esm',
    version: parser.version || '',
    compatibility: {
      parser_api_version: parser.api_version,
      playground_api_version: playgroundApiVersion,
    },
    editions: { file_import: { entry: fileName || title } },
    plotsuite: {},
  };
  const parserUrl = new URL(parser.module, `${modulesBase}/`).href;
  return {
    exe: fileName.toLowerCase().endsWith('.plottranscript.json') ? 'PLOTTRANSCRIPT' : 'PLOTBOOK',
    entry: { game_id: configObject.game_id, parser_id: parser.id, parser_url: parserUrl },
    gameMeta: null,
    configObject,
    expectedConfigSha: '',
    expectedParserSha: parser.sha256.toLowerCase(),
    parserExperimental: parser.experimental === true,
    configUrl: '',
    parserUrl,
  };
}

async function getParserExperimentalFromManifest(parserId, parserUrl, parsersBaseUrl, { cacheBust = false } = {}) {
  const modulesBase = normalizeBaseUrl(parsersBaseUrl || PROD_MODULES_BASE);
  const modulesBaseUrl = new URL(`${modulesBase}/`);
  const targetUrl = assertSafeHttpOrRelativeUrl(parserUrl, 'Parser URL');
  const modulesPath = modulesBaseUrl.pathname.endsWith('/') ? modulesBaseUrl.pathname : `${modulesBaseUrl.pathname}/`;
  if (targetUrl.origin !== modulesBaseUrl.origin || !targetUrl.pathname.startsWith(modulesPath)) {
    return false;
  }

  const { data: manifest } = await fetchJsonWithTimeout(
    new URL('rdk-playground-manifest.json', modulesBaseUrl).href,
    DEFAULT_TIMEOUT_MS,
    { cacheBust }
  );
  const parser = (Array.isArray(manifest?.parsers) ? manifest.parsers : [])
    .find((entry) => entry?.id === parserId);
  if (!parser) throw new Error(`The Modules manifest does not declare parser "${parserId}".`);
  if (parser.experimental !== undefined && typeof parser.experimental !== 'boolean') {
    throw new Error(`Parser "${parserId}" has invalid experimental metadata.`);
  }
  if (typeof parser.module !== 'string' || !parser.module.trim()) {
    throw new Error(`Parser "${parserId}" has no module URL in the Modules manifest.`);
  }
  const declaredModuleUrl = new URL(parser.module, modulesBaseUrl);
  if (declaredModuleUrl.origin !== targetUrl.origin || declaredModuleUrl.pathname !== targetUrl.pathname) {
    throw new Error(`Parser URL does not match the Modules manifest entry for "${parserId}".`);
  }
  return parser.experimental === true;
}

export async function autoResolveModuleForDisc(
  file,
  configsIndexUrl,
  parsersBaseUrl = '',
  { cacheBust = false, allowExperimental = false } = {}
) {
  const isPlotJson = isJsonOrPlotSuiteFile(file);
  const exe = isPlotJson ? null : await detectPsxBootExe(file);
  if (!isPlotJson && !exe) {
    throw new Error(`Could not detect a PS1 boot EXE or PLOTSuite JSON payload in "${file?.name || 'input'}".`);
  }
  const localOrigins = await detectLocalWorkspaceOrigins({ force: cacheBust });
  const effectiveIdxUrl = rewriteCatalogUrl(configsIndexUrl, localOrigins) || localOrigins?.configsIndexUrl || '';
  const effectiveParsersBase = rewriteCatalogUrl(parsersBaseUrl, localOrigins) || localOrigins?.parsersBaseUrl || '';
  if (isStandalonePlotSuiteFile(file)) {
    return resolveStandalonePlotSuiteFile(file, effectiveParsersBase, cacheBust, allowExperimental);
  }
  if (!effectiveIdxUrl) throw new Error(`Detected ${exe || 'PLOTSuite JSON'}, but no configs-index.json URL is configured.`);
  const { url: resolvedIdxUrl, data: index } = await fetchJsonWithTimeout(effectiveIdxUrl, DEFAULT_TIMEOUT_MS, { cacheBust });
  const resolvedParsersBase = effectiveParsersBase
    || rewriteCatalogUrl(index?.parsers_base_url || '', localOrigins)
    || rewriteCatalogUrl(PROD_MODULES_BASE, localOrigins);

  let resolvedId = exe;
  let entry = exe ? index?.by_exe?.[exe] : null;
  let gameMeta = null;

  if (isPlotJson) {
    const plotMatch = findPlotSuiteCatalogMatch(file, index, effectiveParsersBase);
    if (!plotMatch) {
      throw new Error(`No PLOTSuite config registered in ${resolvedIdxUrl}.`);
    }
    resolvedId = plotMatch.exe;
    entry = plotMatch.entry;
    gameMeta = plotMatch.gameMeta;
  } else {
    if (!entry) {
      throw new Error(`No config registered for ${exe} in ${resolvedIdxUrl}.`);
    }
    gameMeta = Array.isArray(index?.games)
      ? index.games.find((g) => g?.game_id === entry.game_id) || null
      : null;
  }

  if (!gameMeta) throw new Error(`No game metadata registered for ${entry.game_id} in ${resolvedIdxUrl}.`);
  if (gameMeta.experimental === true && !allowExperimental) {
    throw new Error('The matching config is marked experimental. Enable experimental modules and configs to resolve this disc.');
  }

  if (Array.isArray(gameMeta.revisions) && gameMeta.revisions.length) {
    const indexedParsersBase = rewriteCatalogUrl(index?.parsers_base_url || '', localOrigins);
    const trustedParsersBase = effectiveParsersBase
      || rewriteCatalogUrl(PROD_MODULES_BASE, localOrigins);
    const revisionParsersBase = indexedParsersBase || trustedParsersBase;
    if (!revisionParsersBase) throw new Error('The Configs index does not define a Modules manifest URL.');
    if (normalizeBaseUrl(revisionParsersBase) !== normalizeBaseUrl(trustedParsersBase)) {
      throw new Error('The Configs index points to a different Modules repository than the configured one.');
    }
    const [{ data: parserManifest }, { data: playgroundManifest }] = await Promise.all([
      fetchJsonWithTimeout(`${revisionParsersBase.replace(/\/+$/, '')}/rdk-playground-manifest.json`, DEFAULT_TIMEOUT_MS, { cacheBust }),
      fetchJsonWithTimeout(new URL('./rdk-pg-modules.json', window.location.href).href, DEFAULT_TIMEOUT_MS, { cacheBust }),
    ]);
    const parsers = (Array.isArray(parserManifest.parsers) ? parserManifest.parsers : []).map((parser) => ({
      id: String(parser?.id || ''),
      version: String(parser?.version || ''),
      api_version: Number.isInteger(parser?.api_version) ? parser.api_version : null,
      sha256: typeof parser?.sha256 === 'string' ? parser.sha256.trim().toLowerCase() : '',
      module_url: parser?.module ? new URL(parser.module, `${revisionParsersBase.replace(/\/+$/, '')}/`).href : '',
      experimental: parser?.experimental === true,
      supported_playground_api_versions: Array.isArray(parser?.supported_playground_api_versions)
        ? parser.supported_playground_api_versions.filter(Number.isInteger)
        : [],
    }));
    const selected = selectCompatibleConfigRevision(gameMeta, parsers, playgroundManifest);
    if (!selected) {
      throw new Error(
        `No tested config revision for ${entry.game_id} matches the deployed PlayGround and parser versions.`
      );
    }
    if (selected.parser.experimental && !allowExperimental) {
      throw new Error('The matching parser is marked experimental. Enable experimental modules and configs to resolve this disc.');
    }
    return {
      exe: resolvedId,
      entry: { ...entry, parser_id: selected.parser.id },
      gameMeta,
      release: selected.proof,
      expectedConfigSha: selected.revision.integrity.config_sha256,
      expectedParserSha: selected.parser.sha256,
      parserExperimental: selected.parser.experimental,
      configUrl: new URL(selected.revision.config_path, resolvedIdxUrl).href,
      parserUrl: rewriteCatalogUrl(selected.parser.module_url, localOrigins),
    };
  }

  const expectedConfigSha = gameMeta.integrity?.config_sha256 || '';
  const expectedParserSha = gameMeta.integrity?.parser_sha256 || '';
  const configUrl = new URL(entry.config_path, resolvedIdxUrl).href;
  const rawParserUrl = entry.parser_url
    || (effectiveParsersBase ? `${effectiveParsersBase.replace(/\/+$/, '')}/${gameMeta.platform === 'plotsuite' ? 'plotsuite' : 'psx'}/index.js` : '');
  const parserUrl = rewriteCatalogUrl(rawParserUrl, localOrigins);
  if (!parserUrl) throw new Error(`Config "${entry.game_id}" does not define a parser URL.`);
  const parserExperimental = await getParserExperimentalFromManifest(
    entry.parser_id || gameMeta.parser_id,
    parserUrl,
    resolvedParsersBase,
    { cacheBust }
  );
  if (parserExperimental && !allowExperimental) {
    throw new Error('The matching parser is marked experimental. Enable experimental modules and configs to resolve this disc.');
  }
  return { exe: resolvedId, entry, gameMeta, expectedConfigSha, expectedParserSha, parserExperimental, configUrl, parserUrl };
}

export async function loadWasmMiddleware(urlStr, opts = {}) {
  const url = assertSafeHttpOrRelativeUrl(urlStr, 'WASM URL');
  if (url.hostname === 'raw.githubusercontent.com') {
    throw new Error(
      'raw.githubusercontent.com does not serve application/wasm MIME headers reliably for instantiateStreaming(). ' +
      'Host standalone Emscripten .wasm middleware on GitHub Pages (*.github.io), Cloudflare R2/Pages, or a local HTTP server.'
    );
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || DEFAULT_TIMEOUT_MS);
  try {
    const res = await fetch(url.href, { signal: controller.signal, cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching WASM module ${url.href}`);
    const bytes = await res.arrayBuffer();
    const imports = opts.imports || {};
    const { module, instance } = await WebAssembly.instantiate(bytes, imports);
    const exports = instance.exports || {};
    const required = Array.isArray(opts.requiredExports) ? opts.requiredExports : [];
    const missing = required.filter((name) => typeof exports[name] !== 'function' && !(exports[name] instanceof WebAssembly.Memory));
    if (missing.length > 0) {
      throw new Error(`WASM module ${url.href} is missing required ABI exports: ${missing.join(', ')}`);
    }
    return {
      url: url.href,
      abi: opts.abi || 'standalone-emscripten/v1',
      module,
      instance,
      exports,
      memory: exports.memory instanceof WebAssembly.Memory ? exports.memory : null,
    };
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error(`Timed out fetching WASM module ${url.href}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function loadModulePair({
  configUrl,
  parserUrl,
  expectedConfigSha = '',
  expectedParserSha = '',
  parsersBaseUrl = '',
  parserExperimental = null,
  allowExperimental = false,
  cacheBust = false,
} = {}) {
  if (!configUrl) throw new Error('Missing config.json URL.');
  const localOrigins = await detectLocalWorkspaceOrigins({ force: cacheBust });
  const targetConfigUrl = rewriteCatalogUrl(configUrl, localOrigins);
  const { url: resolvedCfgUrl, data: config } = await fetchJsonWithTimeout(targetConfigUrl, DEFAULT_TIMEOUT_MS, {
    cacheBust,
    expectedSha256: expectedConfigSha,
  });
  const check = validateGameConfig(config);
  if (!check.ok) {
    throw new Error(`Invalid game config (${resolvedCfgUrl}): ${check.errors.join(' ')}`);
  }
  if (config.experimental === true && !allowExperimental) {
    throw new Error('The config is marked experimental. Enable experimental modules and configs to load it.');
  }
  const resolvedParserInput = rewriteCatalogUrl(
    parserUrl || (typeof config.parser_url === 'string' ? config.parser_url : ''),
    localOrigins
  );
  if (!resolvedParserInput) {
    throw new Error(`Config "${config.game_id}" requires a parser URL (pass ?parser=<url> or set parser in preset).`);
  }
  const isParserExperimental = parserExperimental === true
    || (parserExperimental === null && await getParserExperimentalFromManifest(
      config.parser_id,
      resolvedParserInput,
      parsersBaseUrl,
      { cacheBust }
    ));
  if (isParserExperimental && !allowExperimental) {
    throw new Error('The parser is marked experimental. Enable experimental modules and configs to load it.');
  }
  const resolvedParserSha = expectedParserSha || config.integrity?.parser_sha256 || '';
  const { url: resolvedParserUrl, plugin } = await importParserModule(resolvedParserInput, config.parser_id, {
    cacheBust,
    expectedSha256: resolvedParserSha,
  });
  const runtime = config.runtime || plugin.runtime || 'js-esm';
  return {
    configUrl: resolvedCfgUrl,
    parserUrl: resolvedParserUrl,
    runtime,
    config,
    meta: extractConfigMetadata(config),
    plugin,
    experimental: config.experimental === true || isParserExperimental,
    wasmLoader: loadWasmMiddleware,
  };
}

/**
 * Loads a user-supplied custom ES module parser File directly from disk via a temporary blob URL.
 * Zero eval() / new Function().
 */
export async function importParserFromFile(file, expectedParserId = '') {
  if (!file) throw new Error('Missing local parser module file.');
  const blobUrl = URL.createObjectURL(new Blob([await file.text()], { type: 'text/javascript' }));
  try {
    let mod;
    try {
      mod = await import(/* @vite-ignore */ blobUrl);
    } catch (err) {
      throw new Error(`Failed to import local parser "${file.name}": ${err.message}`);
    }
    const candidates = [mod.default, ...Object.values(mod)].filter(
      (v) => v && typeof v === 'object' && typeof v.id === 'string' && typeof v.canMount === 'function' && typeof v.mount === 'function'
    );
    if (candidates.length === 0) {
      throw new Error(`Local parser "${file.name}" does not export a valid { id, canMount, mount } plugin.`);
    }
    const plugin = (expectedParserId && candidates.find((c) => c.id === expectedParserId)) || candidates[0];
    if (expectedParserId && plugin.id !== expectedParserId) {
      throw new Error(`Parser id mismatch: config requires "${expectedParserId}", module exported "${plugin.id}".`);
    }
    return { url: `local:${file.name}`, plugin };
  } finally {
    setTimeout(() => URL.revokeObjectURL(blobUrl), 2500);
  }
}

/**
 * Flexible loader for custom metadata configs & parser modules:
 * accepts any combination of remote URLs, local Files, or inline validated JSON config object.
 */
export async function loadCustomModulePair({
  configUrl = '',
  configFile = null,
  configObject = null,
  parserUrl = '',
  parserFile = null,
  expectedConfigSha = '',
  expectedParserSha = '',
  parsersBaseUrl = '',
  parserExperimental = null,
  allowExperimental = false,
  cacheBust = false,
} = {}) {
  const localOrigins = await detectLocalWorkspaceOrigins({ force: cacheBust });
  let resolvedCfgUrl = '';
  let config = null;

  if (configFile) {
    try {
      config = JSON.parse(await configFile.text());
    } catch (err) {
      throw new Error(`Invalid JSON in "${configFile.name}": ${err.message}`);
    }
    resolvedCfgUrl = `local:${configFile.name}`;
  } else if (configObject && typeof configObject === 'object') {
    config = configObject;
    resolvedCfgUrl = configUrl || `inline:${config.game_id || 'custom'}`;
  } else if (configUrl) {
    const fetched = await fetchJsonWithTimeout(rewriteCatalogUrl(configUrl, localOrigins), DEFAULT_TIMEOUT_MS, {
      cacheBust,
      expectedSha256: expectedConfigSha,
    });
    resolvedCfgUrl = fetched.url;
    config = fetched.data;
  } else {
    throw new Error('Provide a config.json URL, a local config.json file, or an inline config object.');
  }

  const check = validateGameConfig(config);
  if (!check.ok) {
    throw new Error(`Invalid game config (${resolvedCfgUrl}): ${check.errors.join(' ')}`);
  }
  if (config.experimental === true && !allowExperimental) {
    throw new Error('The config is marked experimental. Enable experimental modules and configs to load it.');
  }

  let resolvedParserUrl = '';
  let plugin = null;
  let isParserExperimental = parserExperimental === true;
  if (parserFile) {
    if (parserExperimental === true && !allowExperimental) {
      throw new Error('The parser is marked experimental. Enable experimental modules and configs to load it.');
    }
    const imported = await importParserFromFile(parserFile, config.parser_id);
    resolvedParserUrl = imported.url;
    plugin = imported.plugin;
  } else {
    const pUrl = rewriteCatalogUrl(
      parserUrl || (typeof config.parser_url === 'string' ? config.parser_url : ''),
      localOrigins
    );
    if (!pUrl) {
      throw new Error(`Config "${config.game_id}" requires a parser URL or local parser .js file.`);
    }
    if (parserExperimental === null) {
      isParserExperimental = await getParserExperimentalFromManifest(
        config.parser_id,
        pUrl,
        parsersBaseUrl,
        { cacheBust }
      );
    }
    if (isParserExperimental && !allowExperimental) {
      throw new Error('The parser is marked experimental. Enable experimental modules and configs to load it.');
    }
    const resolvedParserSha = expectedParserSha || config.integrity?.parser_sha256 || '';
    const imported = await importParserModule(pUrl, config.parser_id, {
      cacheBust,
      expectedSha256: resolvedParserSha,
    });
    resolvedParserUrl = imported.url;
    plugin = imported.plugin;
  }

  const runtime = config.runtime || plugin.runtime || 'js-esm';
  return {
    configUrl: resolvedCfgUrl,
    parserUrl: resolvedParserUrl,
    runtime,
    config,
    meta: extractConfigMetadata(config),
    plugin,
    experimental: config.experimental === true || isParserExperimental,
    wasmLoader: loadWasmMiddleware,
    custom: Boolean(configFile || configObject || parserFile),
  };
}
