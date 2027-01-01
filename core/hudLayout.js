/**
 * RDK.PG Modular Workspace Layout Engine & Public API (`window.RDKLayoutAPI`).
 * Zero-dependency, zero-build ESM — mirrors `themeManager.js` / `window.RDKThemeAPI`.
 *
 * Every built-in preset (`standard`, `adaptive`) and any user-modified layout (`custom`)
 * is expressed with the EXACT same slot/module model:
 *   - Built-in modules : center, tree, info, library, anim, timeline
 *   - Built-in slots   : main, leftSide, leftBottom, rightTopA, rightTopB, rightBottom, centerTabs
 *
 * Collapse priority rules:
 *   - Collapsing `tree` or `info` frees space for the main viewport (`fill`) instead of
 *     stretching the sibling side pane to double width.
 *   - Collapsing bottom docks (`library` or `anim`/`timeline`) lets the panes above expand downward.
 */

export const LAYOUT_STORAGE_KEYS = Object.freeze({
  mode: 'rdk.pg.layout',
  config: 'rdk.pg.layoutConfig',
  surface: 'rdk.pg.layoutSurface',
});

export const LAYOUT_SURFACES = Object.freeze(['floating', 'docked']);

export const LAYOUT_MODULES = Object.freeze([
  { id: 'center', labelKey: 'layout.modCenter', label: 'Viewport', movable: false },
  { id: 'tree', labelKey: 'nav.hierarchy', label: 'Hierarchy', movable: true, allowedSlots: ['leftSide', 'rightTopA', 'rightTopB'] },
  { id: 'info', labelKey: 'nav.inspector', label: 'Inspector', movable: true, allowedSlots: ['leftSide', 'rightTopA', 'rightTopB'] },
  { id: 'library', labelKey: 'dock.assets', label: 'Library', movable: true, allowedSlots: ['rightBottom', 'leftBottom', 'centerTabs'] },
  { id: 'anim', labelKey: 'dock.animation', label: 'Animation', movable: true, allowedSlots: ['leftBottom', 'rightBottom', 'centerTabs'] },
  { id: 'timeline', labelKey: 'dock.timeline', label: 'Timeline', movable: true, allowedSlots: ['leftBottom', 'rightBottom', 'centerTabs'] },
]);

export const LAYOUT_SLOTS = Object.freeze([
  { id: 'main', labelKey: 'layout.slotMain', label: 'Main viewport' },
  { id: 'leftSide', labelKey: 'layout.slotLeftSide', label: 'Left rail' },
  { id: 'leftBottom', labelKey: 'layout.slotLeftBottom', label: 'Below viewport' },
  { id: 'rightTopA', labelKey: 'layout.slotRightTopA', label: 'Right top (A)' },
  { id: 'rightTopB', labelKey: 'layout.slotRightTopB', label: 'Right top (B)' },
  { id: 'rightBottom', labelKey: 'layout.slotRightBottom', label: 'Right bottom' },
  { id: 'centerTabs', labelKey: 'layout.slotCenterTabs', label: 'Center tabs' },
]);

export const DEFAULT_LAYOUT_SIZES = Object.freeze({
  treeW: 256,
  infoW: 292,
  leftBottomH: 204,
  rightBottomH: 248,
});

export const LAYOUT_SIZE_BOUNDS = Object.freeze({
  treeW: { min: 190, max: 460 },
  infoW: { min: 220, max: 520 },
  leftBottomH: { min: 120, max: 540 },
  rightBottomH: { min: 130, max: 620 },
});

export const LAYOUT_PRESETS = Object.freeze({
  standard: Object.freeze({
    id: 'standard',
    labelKey: 'layout.standard',
    label: 'Standard',
    surface: 'floating',
    assignments: Object.freeze({
      center: 'main',
      tree: 'leftSide',
      info: 'rightTopB',
      library: 'rightBottom',
      anim: 'leftBottom',
      timeline: 'leftBottom',
    }),
    anchors: Object.freeze({
      center: Object.freeze({ kind: 'between', edges: ['tree', 'info'], viewportProjection: 'fov-adaptive' }),
      tree: Object.freeze({ kind: 'edge', edge: 'left' }),
      info: Object.freeze({ kind: 'edge', edge: 'right' }),
      library: Object.freeze({ kind: 'parent', parent: 'info', edge: 'bottom' }),
      anim: Object.freeze({ kind: 'parent', parent: 'center', edge: 'bottom' }),
      timeline: Object.freeze({ kind: 'parent', parent: 'center', edge: 'bottom' }),
    }),
    sizes: Object.freeze({ ...DEFAULT_LAYOUT_SIZES }),
  }),
  adaptive: Object.freeze({
    id: 'adaptive',
    labelKey: 'layout.adaptive',
    label: 'Adaptive',
    surface: 'floating',
    assignments: Object.freeze({
      center: 'main',
      tree: 'rightTopA',
      info: 'rightTopB',
      library: 'rightBottom',
      anim: 'leftBottom',
      timeline: 'leftBottom',
    }),
    anchors: Object.freeze({
      center: Object.freeze({ kind: 'between', edges: ['screen-left', 'tree'], viewportProjection: 'fov-adaptive' }),
      tree: Object.freeze({ kind: 'sibling', target: 'info', edge: 'left' }),
      info: Object.freeze({ kind: 'edge', edge: 'right' }),
      library: Object.freeze({ kind: 'parent', parent: 'rightTop', edge: 'bottom' }),
      anim: Object.freeze({ kind: 'parent', parent: 'center', edge: 'bottom' }),
      timeline: Object.freeze({ kind: 'parent', parent: 'center', edge: 'bottom' }),
    }),
    sizes: Object.freeze({ ...DEFAULT_LAYOUT_SIZES }),
  }),
});

const MODULE_MAP = new Map(LAYOUT_MODULES.map((m) => [m.id, m]));
const SLOT_SET = new Set(LAYOUT_SLOTS.map((s) => s.id));

export function clampLayoutSize(key, value) {
  const bounds = LAYOUT_SIZE_BOUNDS[key];
  const fallback = DEFAULT_LAYOUT_SIZES[key];
  const num = Number(value);
  if (!bounds || !Number.isFinite(num)) return fallback;
  return Math.round(Math.max(bounds.min, Math.min(bounds.max, num)));
}

export function normalizeLayoutSurface(surface, fallback = 'floating') {
  const s = String(surface || '').toLowerCase();
  if (LAYOUT_SURFACES.includes(s)) return s;
  return LAYOUT_SURFACES.includes(fallback) ? fallback : 'floating';
}

export function deriveAnchorsFromAssignments(assignments) {
  const treeSlot = assignments?.tree || 'leftSide';
  const infoSlot = assignments?.info || 'rightTopB';
  const treeSameRight = treeSlot === 'rightTopA' && infoSlot === 'rightTopB';
  const leftEdges = [];
  const rightEdges = [];
  if (treeSlot === 'leftSide') leftEdges.push('tree');
  if (infoSlot === 'leftSide') leftEdges.push('info');
  if (treeSlot !== 'leftSide') rightEdges.push('tree');
  if (infoSlot !== 'leftSide') rightEdges.push('info');
  return {
    center: {
      kind: 'between',
      edges: [leftEdges[0] || 'screen-left', rightEdges[0] || 'screen-right'],
      viewportProjection: 'fov-adaptive',
    },
    tree: treeSameRight
      ? { kind: 'sibling', target: 'info', edge: 'left' }
      : { kind: 'edge', edge: treeSlot === 'leftSide' ? 'left' : 'right' },
    info: { kind: 'edge', edge: infoSlot === 'leftSide' ? 'left' : 'right' },
    library: { kind: 'parent', parent: assignments?.library === 'centerTabs' ? 'center' : (assignments?.library || 'rightBottom'), edge: 'bottom' },
    anim: { kind: 'parent', parent: assignments?.anim === 'centerTabs' ? 'center' : (assignments?.anim || 'leftBottom'), edge: 'bottom' },
    timeline: { kind: 'parent', parent: assignments?.timeline === 'centerTabs' ? 'center' : (assignments?.timeline || 'leftBottom'), edge: 'bottom' },
  };
}

export function normalizeLayoutConfig(raw, fallbackPreset = 'standard') {
  const basePreset = LAYOUT_PRESETS[fallbackPreset] ? fallbackPreset : 'standard';
  const base = LAYOUT_PRESETS[basePreset];
  const modeRaw = String(raw?.mode || raw?.id || basePreset).toLowerCase();
  const mode = (modeRaw === 'standard' || modeRaw === 'adaptive' || modeRaw === 'custom')
    ? modeRaw
    : basePreset;
  const surface = normalizeLayoutSurface(raw?.surface, base.surface || 'floating');

  const assignments = { ...base.assignments };
  if (raw?.assignments && typeof raw.assignments === 'object') {
    for (const mod of LAYOUT_MODULES) {
      if (!mod.movable) {
        assignments[mod.id] = 'main';
        continue;
      }
      const req = raw.assignments[mod.id];
      if (typeof req === 'string' && SLOT_SET.has(req) && mod.allowedSlots.includes(req)) {
        assignments[mod.id] = req;
      }
    }
  }

  const sizes = { ...DEFAULT_LAYOUT_SIZES };
  if (raw?.sizes && typeof raw.sizes === 'object') {
    for (const key of Object.keys(DEFAULT_LAYOUT_SIZES)) {
      if (raw.sizes[key] !== undefined) sizes[key] = clampLayoutSize(key, raw.sizes[key]);
    }
  }

  const anchors = mode !== 'custom' && LAYOUT_PRESETS[mode]?.anchors
    ? structuredClone(LAYOUT_PRESETS[mode].anchors)
    : deriveAnchorsFromAssignments(assignments);

  return { mode, surface, assignments, sizes, anchors };
}

/**
 * Compute exact column/row dimensions honoring the viewport-fill priority rule:
 * closing `tree` or `info` shrinks the right column by that pane's own width rather
 * than expanding the sibling pane to fill both slots.
 */
export function computeAdaptiveColumnWidths({
  assignments,
  sizes,
  treeOpen = true,
  infoOpen = true,
  libraryInRightBottom = false,
  libraryOpen = false,
  viewportWidth = 1280,
} = {}) {
  const treeSlot = assignments?.tree || 'rightTopA';
  const infoSlot = assignments?.info || 'rightTopB';

  const leftSideItems = [];
  const rightTopItems = [];

  if (treeOpen) {
    if (treeSlot === 'leftSide') leftSideItems.push({ id: 'tree', w: clampLayoutSize('treeW', sizes?.treeW) });
    else rightTopItems.push({ id: 'tree', w: clampLayoutSize('treeW', sizes?.treeW) });
  }
  if (infoOpen) {
    if (infoSlot === 'leftSide') leftSideItems.push({ id: 'info', w: clampLayoutSize('infoW', sizes?.infoW) });
    else rightTopItems.push({ id: 'info', w: clampLayoutSize('infoW', sizes?.infoW) });
  }

  const gap = 6;
  const maxTotalSide = Math.max(220, Math.floor((viewportWidth || 1280) * 0.62));

  let leftColW = leftSideItems.reduce((s, it) => s + it.w, 0) + Math.max(0, leftSideItems.length - 1) * gap;
  let rightColW = rightTopItems.reduce((s, it) => s + it.w, 0) + Math.max(0, rightTopItems.length - 1) * gap;

  if (libraryInRightBottom && libraryOpen && rightColW === 0) {
    // Keep a sensible width for the bottom-right dock when top panes are collapsed.
    rightColW = Math.max(clampLayoutSize('infoW', sizes?.infoW), 320);
  }

  if (leftColW + rightColW > maxTotalSide) {
    const scale = maxTotalSide / (leftColW + rightColW);
    leftColW = Math.round(leftColW * scale);
    rightColW = Math.round(rightColW * scale);
  }

  return {
    leftColW,
    rightColW,
    leftSideCount: leftSideItems.length,
    rightTopCount: rightTopItems.length,
    rightHasAny: rightColW > 0,
    leftHasAny: leftColW > 0,
  };
}

/**
 * Pure DOM reparenting manager keeping comment anchors so modules never lose
 * listeners, canvas contexts, scroll position, or internal state when moved.
 */
export class HudLayoutManager {
  constructor(modules, slots) {
    this.modules = new Map(Object.entries(modules));
    this.slots = new Map(Object.entries(slots));
    this.anchors = new Map();
    this.assignments = null;

    for (const [name, node] of this.modules) {
      if (!node?.parentNode) throw new Error(`HUD module "${name}" is missing or detached.`);
      const anchor = document.createComment(`hud-module:${name}`);
      node.parentNode.insertBefore(anchor, node);
      this.anchors.set(name, anchor);
    }

    for (const [name, slot] of this.slots) {
      if (!slot) throw new Error(`HUD slot "${name}" is missing.`);
    }
  }

  apply(assignments = {}) {
    for (const name of Object.keys(assignments)) {
      if (!this.modules.has(name)) throw new Error(`Unknown HUD module "${name}".`);
    }

    const next = new Map();
    for (const [name] of this.modules) {
      const slotName = assignments[name] || null;
      if (slotName && !this.slots.has(slotName)) {
        throw new Error(`HUD module "${name}" targets unknown slot "${slotName}".`);
      }
      next.set(name, slotName);
    }

    if (this.assignments && [...next].every(([name, slot]) => this.assignments.get(name) === slot)) {
      return false;
    }

    for (const [name, node] of this.modules) {
      const slotName = next.get(name);
      if (slotName) {
        this.slots.get(slotName).appendChild(node);
      } else {
        const anchor = this.anchors.get(name);
        if (!anchor.parentNode) throw new Error(`HUD module "${name}" has no home position.`);
        anchor.parentNode.insertBefore(node, anchor.nextSibling);
      }
    }
    this.assignments = next;
    return true;
  }
}

export function createLayoutStateStore({ storage = null, initialMode = 'standard' } = {}) {
  const listeners = new Set();
  const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);

  let current = null;
  try {
    const savedSurface = store?.getItem(LAYOUT_STORAGE_KEYS.surface);
    const savedRaw = store?.getItem(LAYOUT_STORAGE_KEYS.config);
    if (savedRaw) {
      const parsed = JSON.parse(savedRaw);
      current = normalizeLayoutConfig({
        ...parsed,
        surface: parsed?.surface || savedSurface || 'floating',
      }, initialMode);
    } else {
      const savedMode = store?.getItem(LAYOUT_STORAGE_KEYS.mode);
      current = normalizeLayoutConfig({
        mode: savedMode || initialMode,
        surface: savedSurface || 'floating',
      }, savedMode || initialMode);
    }
  } catch {
    current = normalizeLayoutConfig({ mode: initialMode, surface: 'floating' }, initialMode);
  }

  const persist = () => {
    try {
      store?.setItem(LAYOUT_STORAGE_KEYS.mode, current.mode);
      store?.setItem(LAYOUT_STORAGE_KEYS.surface, current.surface);
      store?.setItem(LAYOUT_STORAGE_KEYS.config, JSON.stringify({
        mode: current.mode,
        surface: current.surface,
        assignments: current.assignments,
        sizes: current.sizes,
      }));
    } catch {
      // Ignore quota / private-mode storage errors
    }
  };

  const emit = () => {
    const snap = getState();
    for (const fn of listeners) {
      try { fn(snap); } catch { /* ignore subscriber errors */ }
    }
  };

  const getState = () => ({
    mode: current.mode,
    surface: current.surface,
    assignments: { ...current.assignments },
    sizes: { ...current.sizes },
    anchors: structuredClone(current.anchors || deriveAnchorsFromAssignments(current.assignments)),
  });

  const setPreset = (presetId, { shouldPersist = true } = {}) => {
    const preset = LAYOUT_PRESETS[presetId];
    if (!preset) return getState();
    current = normalizeLayoutConfig({
      mode: preset.id,
      surface: current.surface || preset.surface || 'floating',
      assignments: { ...preset.assignments },
      sizes: { ...preset.sizes },
    }, preset.id);
    if (shouldPersist) persist();
    emit();
    return getState();
  };

  const setSurface = (surface, { shouldPersist = true } = {}) => {
    const next = normalizeLayoutSurface(surface, current.surface);
    if (current.surface === next) return getState();
    current = { ...current, surface: next };
    if (shouldPersist) persist();
    emit();
    return getState();
  };

  const moveModule = (moduleId, targetSlot) => {
    const mod = MODULE_MAP.get(moduleId);
    if (!mod || !mod.movable || !mod.allowedSlots.includes(targetSlot)) {
      return getState();
    }
    if (current.assignments[moduleId] === targetSlot) return getState();
    const nextAssignments = { ...current.assignments, [moduleId]: targetSlot };
    current = {
      mode: 'custom',
      surface: current.surface,
      assignments: nextAssignments,
      sizes: { ...current.sizes },
      anchors: deriveAnchorsFromAssignments(nextAssignments),
    };
    persist();
    emit();
    return getState();
  };

  const setSize = (key, value, { markCustom = true } = {}) => {
    if (!(key in DEFAULT_LAYOUT_SIZES)) return getState();
    const clamped = clampLayoutSize(key, value);
    if (current.sizes[key] === clamped) return getState();
    current = {
      mode: markCustom ? 'custom' : current.mode,
      surface: current.surface,
      assignments: { ...current.assignments },
      sizes: { ...current.sizes, [key]: clamped },
      anchors: current.anchors,
    };
    persist();
    emit();
    return getState();
  };

  const applyCustomConfig = (raw) => {
    current = normalizeLayoutConfig({
      ...raw,
      mode: 'custom',
      surface: raw?.surface || current.surface,
    }, current.mode === 'adaptive' ? 'adaptive' : 'standard');
    persist();
    emit();
    return getState();
  };

  const subscribe = (fn) => {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  };

  return { getState, setPreset, setSurface, moveModule, setSize, applyCustomConfig, subscribe };
}

export function installGlobalLayoutApi(store, handlers = {}) {
  const api = {
    version: '1.1.0',
    schema: 'rdk-pg-layout/v1',
    listPresets: () => Object.values(LAYOUT_PRESETS).map((p) => ({
      id: p.id,
      labelKey: p.labelKey,
      label: p.label,
      surface: p.surface || 'floating',
      assignments: { ...p.assignments },
      anchors: structuredClone(p.anchors),
      sizes: { ...p.sizes },
    })),
    listSurfaces: () => [...LAYOUT_SURFACES],
    listModules: () => LAYOUT_MODULES.map((m) => ({
      ...m,
      allowedSlots: m.allowedSlots ? [...m.allowedSlots] : ['main'],
    })),
    listSlots: () => LAYOUT_SLOTS.map((s) => ({ ...s })),
    getState: () => store.getState(),
    setPreset: (presetId) => store.setPreset(presetId),
    setSurface: (surface) => store.setSurface(surface),
    moveModule: (moduleId, targetSlot) => store.moveModule(moduleId, targetSlot),
    setSize: (key, px) => store.setSize(key, px),
    setCollapsed: (moduleId, collapsed) => handlers.onSetCollapsed?.(moduleId, Boolean(collapsed)),
    reset: (presetId = 'standard') => store.setPreset(presetId),
    applyConfig: (cfg) => store.applyCustomConfig(cfg),
    subscribe: (fn) => store.subscribe(fn),
  };
  if (typeof window !== 'undefined') {
    window.RDKLayoutAPI = api;
  }
  return api;
}
