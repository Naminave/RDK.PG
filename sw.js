/* RDK.PG Service Worker — Zero-build, GitHub Pages safe
 * Architecture aligned with RDK Hub:
 * - Separates immutable versioned shell assets from runtime catalogs/modules.
 * - Bypasses HTTP Range requests, cache-busting params (_rdk_bypass, _rdk_v, _ts, _rdk_retry),
 *   and large binary disc files (.bin/.iso/.img).
 * - Supports message commands: RDK_SKIP_WAITING, RDK_PRECACHE_SHELL, RDK_PURGE_CACHES.
 */
const CACHE_VERSION = 'rdk-pg-v100';
const SHELL_CACHE = `${CACHE_VERSION}-shell`;
const RUNTIME_CACHE = `${CACHE_VERSION}-runtime`;

const SHELL_ASSETS = [
  './',
  './index.html',
  './embed.html',
  './embed.js',
  './workbench.css',
  './app.js',
  './i18n.js',
  './presets.json',
  './rdk-pg-modules.json',
  './manifest.webmanifest',
  './locales/es.json',
  './locales/en.json',
  './locales/pt-BR.json',
  './core/pluginHost.js',
  './core/cacheManager.js',
  './core/moduleRegistry.js',
  './core/viewport3d.js',
  './core/viewport2d.js',
  './core/mediaViews.js',
  './core/strAudioStream.js',
  './core/videoSubtitles.js',
  './core/subtitleWorker.js',
  './core/transcriptView.js',
  './core/previewRenderer.js',
  './core/metaSync.js',
  './core/pipPortal.js',
  './core/bsoWave.js',
  './core/metaStudio.js',
  './core/themeManager.js',
  './core/hudLayout.js',
  './core/m3dAssetResolver.js',
  './core/scrollableTabs.js',
  './core/actionTimeline.js',
  './core/audioPlayback.js',
  './core/experimentalMount.js',
  './core/material_animation.js',
  './core/texture_uv_overlay.js',
  './core/shellLoader.js',
  './core/workers/mediaWorker.js',
  './runtime/assetRegistry.js',
  './runtime/embedApi.js',
  './runtime/multiplayer.js',
  './runtime/sessionAdapter.js',
  './runtime/workerPool.js',
  './editor/commandStack.js',
  './editor/editorBridge.js',
  './editor/exporters.js',
  './editor/webmMuxer.js',
  './editor/aviMuxer.js',
  './partials/modals.html',
  './icons/icon.svg',
  './icons/sprite.svg',
  './icons/pwa-192x192.png',
  './icons/pwa-512x512.png',
  './icons/pwa-maskable-512x512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(async (cache) => {
      await Promise.allSettled(
        SHELL_ASSETS.map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => {})
        )
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== SHELL_CACHE && k !== RUNTIME_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  const data = event?.data;
  if (!data || typeof data !== 'object') return;
  const replyPort = event.ports?.[0];

  if (data.type === 'RDK_SKIP_WAITING') {
    self.skipWaiting();
    replyPort?.postMessage({ ok: true });
    return;
  }

  if (data.type === 'RDK_PRECACHE_SHELL') {
    event.waitUntil(
      caches.open(SHELL_CACHE).then(async (cache) => {
        await Promise.allSettled(
          SHELL_ASSETS.map((url) =>
            cache.add(new Request(url, { cache: 'reload' })).catch(() => {})
          )
        );
      }).finally(() => replyPort?.postMessage({ ok: true }))
    );
    return;
  }

  if (data.type === 'RDK_PURGE_CACHES') {
    event.waitUntil(
      caches.keys().then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('rdk-pg-') || k.startsWith('rdk-shell-') || k.startsWith('rdk-games-'))
            .map((k) => caches.delete(k))
        )
      ).finally(() => replyPort?.postMessage({ ok: true }))
    );
  }
});

function hasBypassParam(url) {
  return (
    url.searchParams.has('_rdk_bypass') ||
    url.searchParams.has('_rdk_v') ||
    url.searchParams.has('_ts') ||
    url.searchParams.has('_rdk_retry')
  );
}

function isRangeOrLargeBinary(req, url) {
  if (req.headers.has('range')) return true;
  return /\.(?:bin|iso|img|cue|ccd|mdf|mds|chd|pbp|zip|7z|rar)$/i.test(url.pathname);
}

function isImmutableCdn(url) {
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    return true;
  }
  if (
    url.hostname === 'cdn.jsdelivr.net' &&
    (/\/three@0\.172\.0\//.test(url.pathname) || /\/fflate@0\.8\.2\//.test(url.pathname))
  ) {
    return true;
  }
  return false;
}

function isCatalogJson(url) {
  return /(?:presets|configs-index|rdk-playground-manifest|rdk-pg-modules|config)\.json$/i.test(url.pathname);
}

async function cacheFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res && (res.ok || res.type === 'opaque')) {
    cache.put(req, res.clone()).catch(() => {});
  }
  return res;
}

async function networkFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const netReq = req.cache === 'only-if-cached'
      ? req
      : new Request(req, { cache: 'no-cache' });
    const res = await fetch(netReq);
    if (res && res.ok) {
      cache.put(req, res.clone()).catch(() => {});
    }
    return res;
  } catch {
    const hit = await cache.match(req);
    if (hit) return hit;
    throw new Error('Offline and not cached');
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (hasBypassParam(url)) return;
  if (isRangeOrLargeBinary(req, url)) return;
  if (url.pathname.includes('/core/workers/')) return;

  if (isImmutableCdn(url)) {
    event.respondWith(cacheFirst(req, RUNTIME_CACHE));
    return;
  }

  const isSameOrigin = url.origin === self.location.origin;
  if (isCatalogJson(url)) {
    event.respondWith(networkFirst(req, RUNTIME_CACHE));
    return;
  }

  if (isSameOrigin) {
    event.respondWith(
      networkFirst(req, SHELL_CACHE).catch(async () => {
        if (req.mode === 'navigate') {
          const cache = await caches.open(SHELL_CACHE);
          return (await cache.match('./index.html')) || Response.error();
        }
        return Response.error();
      })
    );
  }
});
