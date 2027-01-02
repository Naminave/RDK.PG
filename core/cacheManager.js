/**
 * Module, CacheStorage & Storage Quota Manager for RDK.PG.
 * Ported from RDK Hub's rdkModuleLoader.ts, gameStorageManager.ts, and SW update cleaner.
 * - Inspects real browser CacheStorage buckets and navigator.storage.estimate().
 * - Soft-reloads catalogs and active remote parser/config modules without dropping loaded discs.
 * - Purges shell + runtime caches, notifies Service Worker to skipWaiting, and performs clean reload.
 */

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export async function requestPersistentStorageIfInstalled() {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;
  if (!isStandalone) return false;
  try {
    if (typeof navigator.storage?.persisted === 'function') {
      const already = await navigator.storage.persisted();
      if (already) return true;
    }
    if (typeof navigator.storage?.persist === 'function') {
      return await navigator.storage.persist();
    }
  } catch {
    return false;
  }
  return false;
}

export function isModelCacheBucket(name = '') {
  const k = String(name || '');
  return k === 'transformers-cache' || k.startsWith('rdk-pg-tinyasr-') || k.startsWith('rdk-pg-models-');
}

async function estimateBucketHeaderBytes(cache, reqs) {
  let bytes = 0;
  let known = 0;
  // Cap concurrent header reads and never pull full response bodies into RAM.
  const limit = Math.min(reqs.length, 64);
  for (let i = 0; i < limit; i++) {
    try {
      const res = await cache.match(reqs[i], { ignoreVary: true });
      const cl = Number(res?.headers?.get('content-length') || 0);
      if (cl > 0) {
        bytes += cl;
        known += 1;
      }
    } catch {
      // Skip unreadable entry
    }
  }
  return { bytes, known };
}

export async function inspectStorageAndCaches() {
  const isStandalone = typeof window !== 'undefined' && (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.navigator?.standalone === true
  );
  const report = {
    online: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
    pwaMode: isStandalone ? 'standalone' : 'browser',
    cacheSupported: typeof window !== 'undefined' && 'caches' in window,
    cacheBuckets: [],
    modelBuckets: [],
    totalCacheEntries: 0,
    shellEntries: 0,
    runtimeEntries: 0,
    modelEntries: 0,
    modelHeaderBytes: 0,
    cacheBytes: null,
    quotaSupported: typeof navigator !== 'undefined' && typeof navigator.storage?.estimate === 'function',
    usedBytes: null,
    quotaBytes: null,
    usagePercent: null,
    persisted: false,
    swSupported: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
    swState: 'none',
    swVersionHint: '',
    swControlled: false,
  };

  if (report.cacheSupported) {
    try {
      const keys = await caches.keys();
      for (const name of keys) {
        try {
          const c = await caches.open(name);
          const reqs = await c.keys();
          const count = reqs.length;
          const isModel = isModelCacheBucket(name);
          let bytes = 0;
          if (isModel && count > 0) {
            const est = await estimateBucketHeaderBytes(c, reqs);
            bytes = est.bytes;
            report.modelHeaderBytes += bytes;
            report.modelBuckets.push({ name, count, bytes, knownBytesCount: est.known });
          } else if (isModel) {
            report.modelBuckets.push({ name, count: 0, bytes: 0, knownBytesCount: 0 });
          }
          report.cacheBuckets.push({ name, count, bytes, kind: name.includes('shell') ? 'shell' : (isModel ? 'model' : 'runtime') });
          report.totalCacheEntries += count;
          if (name.includes('shell')) report.shellEntries += count;
          else if (isModel) report.modelEntries += count;
          else report.runtimeEntries += count;
        } catch {
          report.cacheBuckets.push({ name, count: 0, bytes: 0, kind: 'other' });
        }
      }
    } catch {
      // Ignore restricted storage contexts
    }
  }

  if (report.quotaSupported) {
    try {
      const est = await navigator.storage.estimate();
      if (typeof est?.usage === 'number') report.usedBytes = est.usage;
      if (typeof est?.quota === 'number') report.quotaBytes = est.quota;
      if (typeof est?.usageDetails?.caches === 'number') report.cacheBytes = est.usageDetails.caches;
      if (report.usedBytes !== null && report.quotaBytes && report.quotaBytes > 0) {
        report.usagePercent = Math.min(100, Math.round((report.usedBytes / report.quotaBytes) * 1000) / 10);
      }
      if (typeof navigator.storage?.persisted === 'function') {
        report.persisted = await navigator.storage.persisted().catch(() => false);
      }
    } catch {
      // Ignore estimate failures
    }
  }

  if (report.swSupported) {
    try {
      report.swControlled = Boolean(navigator.serviceWorker.controller);
      const reg = await navigator.serviceWorker.getRegistration('./');
      if (reg) {
        if (reg.waiting) report.swState = 'waiting';
        else if (reg.installing) report.swState = 'installing';
        else if (reg.active) report.swState = 'active';
      }
      const shellBucket = report.cacheBuckets.find((b) => /^rdk-pg-v\d+-shell$/.test(b.name));
      if (shellBucket) {
        report.swVersionHint = shellBucket.name.replace(/-shell$/, '');
      }
    } catch {
      // Ignore SW inspection failures
    }
  }

  return report;
}

export async function clearModelCachesOnly() {
  if (typeof window === 'undefined' || !('caches' in window)) return 0;
  let cleared = 0;
  try {
    const keys = await caches.keys();
    const targets = keys.filter((k) => isModelCacheBucket(k));
    await Promise.all(
      targets.map(async (k) => {
        if (await caches.delete(k)) cleared++;
      })
    );
  } catch {
    // Ignore cache deletion error
  }
  return cleared;
}

export async function clearRuntimeCachesOnly() {
  if (typeof window === 'undefined' || !('caches' in window)) return 0;
  let cleared = 0;
  try {
    const keys = await caches.keys();
    const targets = keys.filter((k) => k.endsWith('-runtime') || k.startsWith('rdk-games-'));
    await Promise.all(
      targets.map(async (k) => {
        if (await caches.delete(k)) cleared++;
      })
    );
  } catch {
    // Ignore cache deletion error
  }
  return cleared;
}

async function sendSwMessage(msg, timeoutMs = 1500) {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return false;
  const target = navigator.serviceWorker.controller;
  if (!target) return false;
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    }, timeoutMs);
    try {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(true);
        }
      };
      target.postMessage(msg, [ch.port2]);
    } catch {
      clearTimeout(timer);
      resolve(false);
    }
  });
}

/**
 * Soft-reloads presets, remote compatibility catalogs, preview caches,
 * internal hot-reloadable ES modules, and remote parser/config modules with cache-busting timestamps,
 * without wiping an open disc session.
 */
export async function reloadModulesSoft({
  loadPresetsCatalogFn,
  loadCompatibilityCatalogFn,
  checkInternalModulesFn = null,
  moduleCtx = null,
  connectModuleFn = null,
  previewRenderer = null,
  configsIndexUrl = '',
  parsersBaseUrl = '',
} = {}) {
  previewRenderer?.clearCache?.();
  await clearRuntimeCachesOnly();

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(
        regs.map(async (r) => {
          await r.update().catch(() => {});
          r.waiting?.postMessage({ type: 'RDK_SKIP_WAITING' });
        })
      );
    } catch {
      // Non-fatal
    }
  }

  let internalUpdate = null;
  if (typeof checkInternalModulesFn === 'function') {
    try {
      internalUpdate = await checkInternalModulesFn();
    } catch {
      internalUpdate = null;
    }
  }

  let catalog = null;
  if (typeof loadPresetsCatalogFn === 'function') {
    catalog = await loadPresetsCatalogFn('./presets.json', { cacheBust: true });
  }

  const nextConfigsIndex = catalog?.configsIndexUrl || configsIndexUrl;
  const nextParsersBase = catalog?.parsersBaseUrl || parsersBaseUrl;

  let compatCatalog = null;
  if (typeof loadCompatibilityCatalogFn === 'function' && (nextConfigsIndex || nextParsersBase)) {
    compatCatalog = await loadCompatibilityCatalogFn(nextConfigsIndex, nextParsersBase, { cacheBust: true });
  }

  let reloadedModule = null;
  const isRemoteConfig = Boolean(moduleCtx?.configUrl && /^https?:\/\//i.test(moduleCtx.configUrl));
  const isRemoteParser = Boolean(moduleCtx?.parserUrl && /^https?:\/\//i.test(moduleCtx.parserUrl));
  if (typeof connectModuleFn === 'function' && moduleCtx && (isRemoteConfig || isRemoteParser)) {
    reloadedModule = await connectModuleFn({
      configUrl: isRemoteConfig ? moduleCtx.configUrl : '',
      configObject: !isRemoteConfig ? moduleCtx.config : null,
      parserUrl: isRemoteParser ? moduleCtx.parserUrl : '',
      cacheBust: true,
    });
  }

  return {
    catalog,
    compatCatalog,
    reloadedModule,
    internalUpdate,
  };
}

/**
 * Full module/cache cleaner: clears all RDK CacheStorage buckets, signals SW update/skipWaiting,
 * clears chunk-recovery cooldown, and forces a cache-busted page reload (?_rdk_v=<ts>).
 */
export async function purgeAllCachesAndReload({ previewRenderer = null, includeModels = false } = {}) {
  try { previewRenderer?.clearCache?.(); } catch {}
  try { sessionStorage.removeItem('rdk_chunk_recover'); } catch {}

  await sendSwMessage({ type: 'RDK_PURGE_CACHES', includeModels }, 1200);

  if (typeof window !== 'undefined' && 'caches' in window) {
    try {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => {
            const isModel = isModelCacheBucket(k);
            if (!includeModels && isModel) return false;
            return k.startsWith('rdk-pg-') || k.startsWith('rdk-shell-') || k.startsWith('rdk-games-') || (includeModels && isModel);
          })
          .map((k) => caches.delete(k))
      );
    } catch {
      // Continue with reload
    }
  }

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(
        regs.map(async (r) => {
          await r.update().catch(() => {});
          r.waiting?.postMessage({ type: 'RDK_SKIP_WAITING' });
        })
      );
    } catch {
      // Ignore SW update failure
    }
  }

  try {
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.set('_rdk_v', String(Date.now()));
    window.location.replace(nextUrl.toString());
  } catch {
    window.location.reload();
  }
}
