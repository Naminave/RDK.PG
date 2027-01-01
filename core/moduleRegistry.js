/**
 * Internal PlayGround Module Registry & Selective Hot-Reload Engine.
 * Modeled on RDK Hub's rdkModuleLoader.ts for zero-build GitHub Pages ES modules:
 * - Tracks internal PlayGround modules declared in ./rdk-pg-modules.json.
 * - Allows selective module re-import (?_ts=) when hotReloadable=true without reloading the page.
 * - Classifies updates as 'none' | 'data' | 'modules' | 'critical' so core WebGL/shell updates
 *   trigger a clean full-page reload while data/UI/meta modules refresh in place.
 */

const SAFE_REL_JS_RE = /^\.\/[a-zA-Z0-9_./-]+\.js$/;

const loadedModules = new Map();
let bootManifest = null;
let latestManifest = null;

export function isSafeInternalModulePath(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.startsWith('//')) return false;
  return SAFE_REL_JS_RE.test(trimmed);
}

export async function loadInternalManifest({ cacheBust = false } = {}) {
  const baseUrl = new URL('./rdk-pg-modules.json', document.baseURI);
  if (cacheBust) baseUrl.searchParams.set('_ts', String(Date.now()));
  const res = await fetch(baseUrl.href, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status} loading rdk-pg-modules.json`);
  const raw = await res.json();
  if (!raw || typeof raw !== 'object' || !raw.modules) {
    throw new Error('Invalid rdk-pg-modules.json manifest.');
  }

  const clean = {
    schema: String(raw.schema || 'rdk-pg-modules/v1'),
    version: String(raw.version || '1.0.0'),
    playground_api_version: Number.isInteger(raw.playground_api_version) ? raw.playground_api_version : null,
    buildHash: String(raw.buildHash || ''),
    coreHash: String(raw.coreHash || ''),
    externalContracts: raw.externalContracts || null,
    modules: {},
  };

  for (const [id, entry] of Object.entries(raw.modules)) {
    if (!entry || typeof entry !== 'object') continue;
    if (!isSafeInternalModulePath(entry.entry)) continue;
    clean.modules[id] = {
      id,
      entry: String(entry.entry).trim(),
      group: String(entry.group || 'core'),
      role: String(entry.role || (entry.group === 'editor' ? 'plot' : 'play')),
      hotReloadable: Boolean(entry.hotReloadable),
      version: String(entry.version || '1.0.0'),
    };
  }

  if (!bootManifest) bootManifest = clean;
  latestManifest = clean;
  return clean;
}

export function getInternalManifestSnapshot() {
  return latestManifest || bootManifest;
}

export async function hotReloadInternalModule(id, { cacheBust = true } = {}) {
  const manifest = latestManifest || bootManifest || (await loadInternalManifest({ cacheBust }));
  const meta = manifest?.modules?.[id];
  if (!meta) throw new Error(`Unknown internal module "${id}".`);
  if (!meta.hotReloadable) {
    return { id, status: 'requires-full-reload', module: null };
  }
  const url = new URL(meta.entry, document.baseURI);
  if (cacheBust) url.searchParams.set('_ts', String(Date.now()));
  const mod = await import(/* @vite-ignore */ url.href);
  loadedModules.set(id, { ...meta, exports: mod, loadedAt: Date.now() });
  return { id, status: 'hot-reloaded', module: mod };
}

export async function checkAndApplyModuleUpdates() {
  const prev = bootManifest;
  const next = await loadInternalManifest({ cacheBust: true });

  if (!prev) {
    return {
      kind: 'none',
      changedModules: [],
      deferredModules: [],
      requiresFullReload: false,
      manifest: next,
    };
  }

  const coreChanged = Boolean(prev.coreHash && next.coreHash && prev.coreHash !== next.coreHash);
  const buildChanged = Boolean(prev.buildHash && next.buildHash && prev.buildHash !== next.buildHash);
  const versionChanged = Boolean(prev.version && next.version && prev.version !== next.version);
  if (coreChanged || buildChanged || versionChanged) {
    return {
      kind: 'critical',
      changedModules: [],
      deferredModules: Object.keys(next.modules),
      requiresFullReload: true,
      manifest: next,
    };
  }

  const hotChanged = [];
  const criticalChanged = [];

  for (const [id, nextMeta] of Object.entries(next.modules)) {
    const prevMeta = prev.modules?.[id];
    if (!prevMeta || prevMeta.version !== nextMeta.version || prevMeta.entry !== nextMeta.entry) {
      if (nextMeta.hotReloadable) hotChanged.push(id);
      else criticalChanged.push(id);
    }
  }

  if (criticalChanged.length > 0) {
    return {
      kind: 'critical',
      changedModules: hotChanged,
      deferredModules: criticalChanged,
      requiresFullReload: true,
      manifest: next,
    };
  }

  if (hotChanged.length > 0) {
    const reloaded = [];
    for (const id of hotChanged) {
      try {
        const res = await hotReloadInternalModule(id, { cacheBust: true });
        if (res.status === 'hot-reloaded') reloaded.push(id);
      } catch {
        criticalChanged.push(id);
      }
    }
    if (criticalChanged.length > 0) {
      return {
        kind: 'critical',
        changedModules: reloaded,
        deferredModules: criticalChanged,
        requiresFullReload: true,
        manifest: next,
      };
    }
    bootManifest = next;
    return {
      kind: 'modules',
      changedModules: reloaded,
      deferredModules: [],
      requiresFullReload: false,
      manifest: next,
    };
  }

  return {
    kind: prev.buildHash !== next.buildHash ? 'data' : 'none',
    changedModules: [],
    deferredModules: [],
    requiresFullReload: false,
    manifest: next,
  };
}
