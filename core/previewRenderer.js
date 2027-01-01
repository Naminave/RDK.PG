/**
 * Lazy 3D & Media Thumbnail Renderer for the unified RDK.PG Library explorer.
 * - Uses ONE shared offscreen low-power WebGLRenderer (antialias: false, 128px).
 * - Shares cached PSX CanvasTextures across thumbnails (never re-uploads per card).
 * - Encodes previews off the main thread via canvas.toBlob('image/webp') -> object URLs.
 * - Runs jobs strictly during idle slices (requestIdleCallback) and supports
 *   cancelPending() + setPaused() so orbiting the 3D scene and scrolling panels stay smooth.
 */
import * as THREE from 'three';

function scheduleIdle(fn, timeout = 180) {
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(() => fn(), { timeout });
    return () => window.cancelIdleCallback?.(id);
  }
  const id = setTimeout(fn, 48);
  return () => clearTimeout(id);
}

function encodeCanvasUrl(canvas) {
  if (!canvas) return Promise.resolve(null);
  if (typeof canvas.toBlob === 'function') {
    return new Promise((resolve) => {
      try {
        canvas.toBlob((blob) => {
          if (blob) {
            resolve({ url: URL.createObjectURL(blob), isBlob: true });
          } else {
            resolve({ url: canvas.toDataURL('image/png'), isBlob: false });
          }
        }, 'image/webp', 0.82);
      } catch {
        try {
          resolve({ url: canvas.toDataURL('image/png'), isBlob: false });
        } catch {
          resolve(null);
        }
      }
    });
  }
  try {
    return Promise.resolve({ url: canvas.toDataURL('image/png'), isBlob: false });
  } catch {
    return Promise.resolve(null);
  }
}

export class AssetPreviewRenderer {
  constructor(size = 128) {
    this.size = size;
    this.cache = new Map();
    this.blobUrls = new Set();
    this.texCache = new Map();
    this.queue = [];
    this.queuedKeys = new Set();
    this.running = false;
    this.paused = false;
    this.cancelScheduled = null;
    this.gen = 0;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.disposed = false;
  }

  _disposeTexCache() {
    for (const tex of this.texCache.values()) {
      try { tex?.dispose?.(); } catch { /* ignore */ }
    }
    this.texCache.clear();
  }

  _revokeBlobUrls() {
    for (const u of this.blobUrls) {
      try { URL.revokeObjectURL(u); } catch { /* ignore */ }
    }
    this.blobUrls.clear();
  }

  cancelPending() {
    this.gen += 1;
    this.queue = [];
    this.queuedKeys.clear();
    if (typeof this.cancelScheduled === 'function') {
      this.cancelScheduled();
      this.cancelScheduled = null;
    }
    this.running = false;
  }

  clearCache() {
    this.cancelPending();
    this.cache.clear();
    this._revokeBlobUrls();
    this._disposeTexCache();
  }

  setPaused(paused) {
    const next = Boolean(paused);
    if (this.paused === next) return;
    this.paused = next;
    if (next) {
      if (typeof this.cancelScheduled === 'function') {
        this.cancelScheduled();
        this.cancelScheduled = null;
      }
      this.running = false;
    } else if (this.queue.length && !this.disposed) {
      this._pump();
    }
  }

  getCachedTexture(key, makeCanvasFn) {
    if (this.texCache.has(key)) return this.texCache.get(key);
    const cvs = typeof makeCanvasFn === 'function' ? makeCanvasFn() : null;
    if (!cvs) {
      this.texCache.set(key, null);
      return null;
    }
    const tex = new THREE.CanvasTexture(cvs);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    this.texCache.set(key, tex);
    return tex;
  }

  async cacheCanvas(key, canvas) {
    if (this.disposed || !key || !canvas) return null;
    if (this.cache.has(key)) return this.cache.get(key);
    const enc = await encodeCanvasUrl(canvas);
    if (!enc?.url || this.disposed) {
      if (enc?.isBlob && enc.url) {
        try { URL.revokeObjectURL(enc.url); } catch { /* ignore */ }
      }
      return null;
    }
    if (enc.isBlob) this.blobUrls.add(enc.url);
    this.cache.set(key, enc.url);
    return enc.url;
  }

  _ensureRenderer() {
    if (this.disposed) return false;
    if (this.renderer) return true;
    try {
      this.renderer = new THREE.WebGLRenderer({
        alpha: true,
        antialias: false,
        preserveDrawingBuffer: true,
        powerPreference: 'low-power',
      });
      this.renderer.setPixelRatio(1);
      this.renderer.setSize(this.size, this.size, false);
      this.renderer.outputColorSpace = THREE.SRGBColorSpace;
      this.scene = new THREE.Scene();
      const hemi = new THREE.HemisphereLight(0xf1f5f9, 0x334155, 1.3);
      const key = new THREE.DirectionalLight(0xfff4e6, 0.95);
      key.position.set(200, 320, 260);
      this.scene.add(hemi, key);
      this.camera = new THREE.PerspectiveCamera(40, 1, 1, 20000);
      return true;
    } catch {
      this.renderer = null;
      return false;
    }
  }

  getCached(key) {
    return this.cache.get(key) || null;
  }

  dequeue(key) {
    if (!key || !this.queuedKeys.has(key)) return false;
    this.queuedKeys.delete(key);
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i].key === key) {
        this.queue.splice(i, 1);
      }
    }
    return true;
  }

  enqueue(key, buildObjectFn, onReady, { priority = true, shouldRun = null } = {}) {
    if (this.disposed) return;
    if (this.cache.has(key)) {
      onReady(this.cache.get(key));
      return;
    }
    if (this.queuedKeys.has(key)) {
      if (priority) {
        const idx = this.queue.findIndex((j) => j.key === key);
        if (idx > 0) {
          const [existing] = this.queue.splice(idx, 1);
          if (shouldRun) existing.shouldRun = shouldRun;
          existing.onReady = onReady;
          this.queue.unshift(existing);
        }
      }
      return;
    }
    this.queuedKeys.add(key);
    const job = { key, buildObjectFn, onReady, gen: this.gen, shouldRun };
    if (priority) this.queue.unshift(job);
    else this.queue.push(job);
    this._pump();
  }

  _scheduleNext(fn) {
    if (this.disposed || this.paused || !this.queue.length) {
      this.running = false;
      this.cancelScheduled = null;
      return;
    }
    this.cancelScheduled = scheduleIdle(() => {
      this.cancelScheduled = null;
      fn();
    }, 180);
  }

  _pump() {
    if (this.running || this.paused || !this.queue.length || this.disposed) return;
    this.running = true;
    const step = async () => {
      if (this.disposed || this.paused) {
        this.running = false;
        return;
      }
      let job = null;
      while (this.queue.length) {
        const cand = this.queue.shift();
        this.queuedKeys.delete(cand.key);
        if (cand.gen !== this.gen) continue;
        if (typeof cand.shouldRun === 'function' && !cand.shouldRun()) continue;
        job = cand;
        break;
      }
      if (!job) {
        this.running = false;
        return;
      }
      if (this.cache.has(job.key)) {
        job.onReady(this.cache.get(job.key));
        this._scheduleNext(step);
        return;
      }
      if (!this._ensureRenderer()) {
        this.running = false;
        return;
      }
      let obj = null;
      try {
        obj = await job.buildObjectFn();
        if (this.disposed || this.paused || job.gen !== this.gen) {
          this._scheduleNext(step);
          return;
        }
        if (typeof job.shouldRun === 'function' && !job.shouldRun()) {
          this._scheduleNext(step);
          return;
        }
        if (!obj) {
          this._scheduleNext(step);
          return;
        }
        this.scene.add(obj);
        const box = new THREE.Box3().setFromObject(obj);
        const center = box.getCenter(new THREE.Vector3());
        const sz = box.getSize(new THREE.Vector3());
        const maxDim = Math.max(sz.x, sz.y, sz.z, 20);
        const dist = maxDim * 1.9;
        this.camera.position.set(center.x + dist * 0.62, center.y + dist * 0.42, center.z + dist * 0.85);
        this.camera.near = Math.max(0.5, dist * 0.01);
        this.camera.far = dist * 20;
        this.camera.lookAt(center);
        this.camera.updateProjectionMatrix();

        this.renderer.clear();
        this.renderer.render(this.scene, this.camera);
        const enc = await encodeCanvasUrl(this.renderer.domElement);
        if (enc?.url) {
          if (this.disposed) {
            if (enc.isBlob) {
              try { URL.revokeObjectURL(enc.url); } catch { /* ignore */ }
            }
          } else {
            if (enc.isBlob) this.blobUrls.add(enc.url);
            this.cache.set(job.key, enc.url);
            if (job.gen === this.gen) job.onReady(enc.url);
          }
        }
      } catch {
        // Ignore single asset preview failure
      } finally {
        if (obj) {
          this.scene.remove(obj);
          obj.traverse((n) => {
            if (n.isMesh) {
              n.geometry?.dispose?.();
              if (!n.userData.sharedTex) {
                n.material?.map?.dispose?.();
              }
              n.material?.dispose?.();
            }
          });
        }
        this._scheduleNext(step);
      }
    };
    this._scheduleNext(step);
  }

  dispose() {
    this.disposed = true;
    this.cancelPending();
    this.cache.clear();
    this._revokeBlobUrls();
    this._disposeTexCache();
    if (this.renderer) {
      this.renderer.dispose();
      this.renderer = null;
    }
  }
}
