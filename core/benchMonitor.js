/**
 * Zero-overhead opt-in Benchmark & Telemetry monitor for RDK.PG.
 * - Inactive by default (localStorage key: 'rdk.pg.benchmarkMode').
 * - Collects live FPS / frame time (avg & p95), DOM node counts, Long Tasks,
 *   JS heap (when exposed), CacheStorage buckets, and resource timings grouped by layer
 *   (RDK.PG, RDK.PG.Modules, RDK.PG.Configs, CDN / Models).
 * - Exports sanitized JSON snapshots without any disc binary contents or secrets.
 */

const STORAGE_KEY = 'rdk.pg.benchmarkMode';
const MAX_FRAME_SAMPLES = 120;
const marks = [];

export function isBenchEnabled() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function recordBenchMark(label, durationMs, meta = null) {
  if (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEY) !== '1') return;
  const entry = {
    label: String(label || 'mark'),
    durationMs: Math.round((Number(durationMs) || 0) * 100) / 100,
    at: new Date().toISOString(),
  };
  if (meta && typeof meta === 'object') entry.meta = meta;
  marks.push(entry);
  if (marks.length > 80) marks.shift();
}

export function classifyResourceLayer(url = '') {
  const s = String(url || '');
  if (s.includes('/RDK.PG.Modules/')) return 'modules';
  if (s.includes('/RDK.PG.Configs/')) return 'configs';
  if (s.includes('huggingface.co') || s.includes('.hf.co') || s.includes('tinyasr') || s.includes('bergamot') || s.includes('transformers')) {
    return 'models';
  }
  if (s.includes('/RDK.PG/') || (typeof location !== 'undefined' && s.startsWith(location.origin))) {
    return 'frontend';
  }
  return 'cdn';
}

export function summarizeResources(entries = []) {
  const buckets = {
    frontend: { count: 0, totalMs: 0, bytes: 0 },
    modules: { count: 0, totalMs: 0, bytes: 0 },
    configs: { count: 0, totalMs: 0, bytes: 0 },
    models: { count: 0, totalMs: 0, bytes: 0 },
    cdn: { count: 0, totalMs: 0, bytes: 0 },
  };
  for (const e of entries) {
    const layer = classifyResourceLayer(e?.name || '');
    const b = buckets[layer];
    b.count += 1;
    b.totalMs += Number(e?.duration) || 0;
    b.bytes += Number(e?.transferSize) || Number(e?.encodedBodySize) || 0;
  }
  for (const k of Object.keys(buckets)) {
    buckets[k].totalMs = Math.round(buckets[k].totalMs * 10) / 10;
  }
  return buckets;
}

export function computeFrameStats(samples = []) {
  if (!samples.length) return { fps: 0, avgMs: 0, p95Ms: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const avgMs = sum / sorted.length;
  const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return {
    fps: avgMs > 0 ? Math.round((1000 / avgMs) * 10) / 10 : 0,
    avgMs: Math.round(avgMs * 100) / 100,
    p95Ms: Math.round(sorted[p95Idx] * 100) / 100,
  };
}

export async function collectBenchSnapshot({ versions = {}, frameSamples = [], longTaskCount = 0 } = {}) {
  const domNodes = typeof document !== 'undefined' ? document.getElementsByTagName('*').length : 0;
  const hiddenNodes = typeof document !== 'undefined' ? document.querySelectorAll('[hidden]').length : 0;
  const resourceEntries = typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function'
    ? performance.getEntriesByType('resource')
    : [];
  const mem = typeof performance !== 'undefined' && performance.memory
    ? {
        usedMB: Math.round((performance.memory.usedJSHeapSize / (1024 * 1024)) * 10) / 10,
        limitMB: Math.round((performance.memory.jsHeapSizeLimit / (1024 * 1024)) * 10) / 10,
      }
    : null;

  let storage = null;
  if (typeof navigator !== 'undefined' && typeof navigator.storage?.estimate === 'function') {
    try {
      const est = await navigator.storage.estimate();
      storage = {
        usedMB: Math.round(((est.usage || 0) / (1024 * 1024)) * 100) / 100,
        quotaMB: Math.round(((est.quota || 0) / (1024 * 1024)) * 10) / 10,
      };
    } catch { storage = null; }
  }

  const cachesReport = [];
  if (typeof caches !== 'undefined') {
    try {
      const keys = await caches.keys();
      for (const k of keys) {
        try {
          const c = await caches.open(k);
          const list = await c.keys();
          cachesReport.push({ name: k, entries: list.length });
        } catch {
          cachesReport.push({ name: k, entries: -1 });
        }
      }
    } catch { /* ignore */ }
  }

  return {
    schema: 'rdk-pg-benchmark/v1',
    capturedAt: new Date().toISOString(),
    versions,
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
    viewport: typeof window !== 'undefined' ? { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 } : null,
    frames: computeFrameStats(frameSamples),
    longTaskCount,
    dom: { total: domNodes, hidden: hiddenNodes, visible: Math.max(0, domNodes - hiddenNodes) },
    memory: mem,
    storage,
    caches: cachesReport,
    resourcesByLayer: summarizeResources(resourceEntries),
    marks: [...marks],
  };
}

export function runQuickMicroBench() {
  const tDom0 = performance.now();
  const frag = document.createDocumentFragment();
  for (let i = 0; i < 200; i++) {
    const d = document.createElement('div');
    d.textContent = String(i);
    frag.appendChild(d);
  }
  const domCreateMs = Math.round((performance.now() - tDom0) * 100) / 100;

  const tQuery0 = performance.now();
  const qCount = document.querySelectorAll('[hidden]').length;
  const domQueryMs = Math.round((performance.now() - tQuery0) * 100) / 100;

  const sample = { items: Array.from({ length: 250 }, (_, i) => ({ id: i, k: `k_${i}`, v: i * 1.5 })) };
  const tClone0 = performance.now();
  const cloned = typeof structuredClone === 'function' ? structuredClone(sample) : JSON.parse(JSON.stringify(sample));
  const cloneMs = Math.round((performance.now() - tClone0) * 100) / 100;

  const res = { domCreate200Ms: domCreateMs, domQueryHiddenMs: domQueryMs, hiddenFound: qCount, clone250Ms: cloneMs, items: cloned.items.length };
  recordBenchMark('quick-micro-bench', domCreateMs + domQueryMs + cloneMs, res);
  return res;
}

export function initBenchMonitor({ getVersions = () => ({}) } = {}) {
  if (typeof document === 'undefined' || typeof window === 'undefined') return null;

  let active = false;
  let rafId = 0;
  let lastTs = 0;
  let timerId = 0;
  let observer = null;
  let longTaskCount = 0;
  const frameSamples = [];
  let hudEl = null;
  let bodyEl = null;

  const exportSnapshot = async () => {
    const snap = await collectBenchSnapshot({
      versions: getVersions(),
      frameSamples,
      longTaskCount,
    });
    const blob = new Blob([`${JSON.stringify(snap, null, 2)}\n`], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rdk-pg-benchmark-${snap.capturedAt.replace(/[:.]/g, '-')}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    return snap;
  };

  const ensureHud = () => {
    if (hudEl) return hudEl;
    hudEl = document.createElement('aside');
    hudEl.id = 'rdk-bench-hud';
    hudEl.className = 'rdk-hud-surface mono';
    hudEl.hidden = true;
    hudEl.style.cssText = 'position:fixed;right:12px;top:60px;z-index:60;width:270px;padding:8px 10px;border:1px solid var(--hud-border);border-radius:10px;font-size:11px;line-height:1.45;color:var(--text);box-shadow:0 12px 32px rgba(0,0,0,0.48);';

    const head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:6px;cursor:grab;user-select:none;font-weight:700;';
    const title = document.createElement('span');
    title.textContent = 'Benchmark';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn compact';
    closeBtn.textContent = '×';
    closeBtn.style.cssText = 'min-height:22px;padding:0 6px;';
    closeBtn.addEventListener('click', () => setEnabled(false, true));
    head.append(title, closeBtn);

    let drag = false;
    let sx = 0;
    let sy = 0;
    let ol = 0;
    let ot = 0;
    head.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const r = hudEl.getBoundingClientRect();
      drag = true;
      sx = e.clientX;
      sy = e.clientY;
      ol = r.left;
      ot = r.top;
      hudEl.style.right = 'auto';
      hudEl.style.left = `${Math.round(ol)}px`;
      hudEl.style.top = `${Math.round(ot)}px`;
      try { head.setPointerCapture(e.pointerId); } catch {}
    });
    head.addEventListener('pointermove', (e) => {
      if (!drag) return;
      hudEl.style.left = `${Math.round(Math.max(4, Math.min(window.innerWidth - 120, ol + (e.clientX - sx))))}px`;
      hudEl.style.top = `${Math.round(Math.max(48, Math.min(window.innerHeight - 60, ot + (e.clientY - sy))))}px`;
    });
    head.addEventListener('pointerup', () => { drag = false; });
    head.addEventListener('pointercancel', () => { drag = false; });

    bodyEl = document.createElement('pre');
    bodyEl.style.cssText = 'margin:0 0 8px;white-space:pre-wrap;font-size:10.5px;color:var(--text-muted);';

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:6px;';
    const runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'btn compact';
    runBtn.textContent = 'Run bench';
    runBtn.style.flex = '1';
    runBtn.addEventListener('click', () => {
      const m = runQuickMicroBench();
      void refresh();
      if (bodyEl) bodyEl.title = `Last micro-bench: ${JSON.stringify(m)}`;
    });

    const expBtn = document.createElement('button');
    expBtn.type = 'button';
    expBtn.className = 'btn compact primary';
    expBtn.textContent = 'Export JSON';
    expBtn.style.flex = '1';
    expBtn.addEventListener('click', () => { void exportSnapshot(); });
    actions.append(runBtn, expBtn);

    hudEl.append(head, bodyEl, actions);
    document.body.appendChild(hudEl);
    return hudEl;
  };

  const refresh = async () => {
    if (!active || !bodyEl) return;
    const snap = await collectBenchSnapshot({
      versions: getVersions(),
      frameSamples,
      longTaskCount,
    });
    const cacheTotal = snap.caches.reduce((sum, c) => sum + Math.max(0, c.entries), 0);
    const lines = [
      `FPS: ${snap.frames.fps} (${snap.frames.avgMs} ms avg, p95 ${snap.frames.p95Ms})`,
      `DOM: ${snap.dom.total} (${snap.dom.visible} vis / ${snap.dom.hidden} hid)`,
      `Long tasks: ${snap.longTaskCount}`,
      snap.memory ? `Heap: ${snap.memory.usedMB} / ${snap.memory.limitMB} MB` : 'Heap: n/a',
      snap.storage ? `Storage: ${snap.storage.usedMB} / ${snap.storage.quotaMB} MB` : 'Storage: n/a',
      `Caches: ${snap.caches.length} buckets (${cacheTotal} entries)`,
      `Res: PG=${snap.resourcesByLayer.frontend.count} MOD=${snap.resourcesByLayer.modules.count} CFG=${snap.resourcesByLayer.configs.count} ML=${snap.resourcesByLayer.models.count}`,
    ];
    if (marks.length) {
      const last = marks[marks.length - 1];
      lines.push(`Last: ${last.label} ${last.durationMs} ms`);
    }
    bodyEl.textContent = lines.join('\n');
  };

  const loop = (ts) => {
    if (!active) return;
    if (lastTs > 0) {
      const dt = ts - lastTs;
      if (dt > 0 && dt < 2000) {
        frameSamples.push(dt);
        if (frameSamples.length > MAX_FRAME_SAMPLES) frameSamples.shift();
      }
    }
    lastTs = ts;
    rafId = requestAnimationFrame(loop);
  };

  const setEnabled = (enabled, persist = true) => {
    const next = Boolean(enabled);
    if (persist) {
      try { localStorage.setItem(STORAGE_KEY, next ? '1' : '0'); } catch {}
    }
    const toggle = document.getElementById('opt-benchmark-mode');
    if (toggle) toggle.checked = next;
    if (next === active) return;
    active = next;
    window.dispatchEvent(new CustomEvent('rdk-pg:benchmark-toggle', { detail: { enabled: active } }));
    ensureHud();
    hudEl.hidden = !active;
    if (active) {
      lastTs = 0;
      frameSamples.length = 0;
      if (typeof PerformanceObserver === 'function') {
        try {
          observer = new PerformanceObserver((list) => {
            longTaskCount += list.getEntries().length;
          });
          observer.observe({ entryTypes: ['longtask'] });
        } catch { observer = null; }
      }
      rafId = requestAnimationFrame(loop);
      void refresh();
      timerId = window.setInterval(() => { void refresh(); }, 1000);
    } else {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      if (timerId) clearInterval(timerId);
      timerId = 0;
      if (observer) {
        observer.disconnect();
        observer = null;
      }
    }
  };

  const injectToggle = () => {
    if (document.getElementById('opt-benchmark-mode')) return;
    const anchor = document.getElementById('opt-dev-diag')?.closest('label');
    if (!anchor?.parentElement) return;
    const label = document.createElement('label');
    label.className = 'check-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.id = 'opt-benchmark-mode';
    cb.checked = (() => {
      try { return localStorage.getItem(STORAGE_KEY) === '1'; } catch { return false; }
    })();
    cb.addEventListener('change', (e) => setEnabled(e.target.checked, true));
    const span = document.createElement('span');
    span.textContent = 'Benchmark / Telemetry (HUD + Export)';
    label.append(cb, span);
    anchor.after(label);
    if (cb.checked) setEnabled(true, false);
  };

  const getSnapshot = () => collectBenchSnapshot({
    versions: getVersions(),
    frameSamples,
    longTaskCount,
  });

  injectToggle();
  return { setEnabled, refresh, recordBenchMark, collectBenchSnapshot, getSnapshot, exportSnapshot, runQuickMicroBench };
}
