/* RDK.PG Internal Theme Manager & Metadata Registry (100% static, zero dependencies)
 * Supports:
 * - 9 built-in palettes: amber, emerald, azure, graphite, bronze, crimson, deep-blue, pastel-pink, incandescent
 * - 4 tone modes: dark, dim (intermediate dark), soft-light (semi-light), light
 * - Safe registration of custom / third-party theme metadata objects or JSON
 *   (exposed via window.RDKThemeAPI for optional external extensions).
 */

export const THEME_STORAGE_KEYS = Object.freeze({
  theme: 'rdk.pg.theme',
  tone: 'rdk.pg.tone',
  palette: 'rdk.pg.palette',
  customThemes: 'rdk.pg.customThemes',
});

export const THEME_TONES = Object.freeze(['dark', 'dim', 'soft-light', 'light']);

export const BUILTIN_THEMES = Object.freeze([
  {
    id: 'amber',
    labelKey: 'theme.palAmber',
    label: 'Orange (Amber)',
    author: 'RDK.PG',
    version: '1.0.0',
    builtin: true,
    metaColors: {
      dark: '#0c0906',
      dim: '#1c150f',
      'soft-light': '#ece3d5',
      light: '#f7f1e7',
    },
  },
  {
    id: 'emerald',
    labelKey: 'theme.palEmerald',
    label: 'Green (Emerald)',
    author: 'RDK.PG',
    version: '1.0.0',
    builtin: true,
    metaColors: {
      dark: '#070b09',
      dim: '#121d18',
      'soft-light': '#ddeae3',
      light: '#eff5f2',
    },
  },
  {
    id: 'azure',
    labelKey: 'theme.palAzure',
    label: 'Blue (Cobalt)',
    author: 'RDK.PG',
    version: '1.0.0',
    builtin: true,
    metaColors: {
      dark: '#070b12',
      dim: '#131d2d',
      'soft-light': '#dce7f3',
      light: '#eff5fb',
    },
  },
  {
    id: 'graphite',
    labelKey: 'theme.palGraphite',
    label: 'Gray (Graphite)',
    author: 'RDK.PG',
    version: '1.0.0',
    builtin: true,
    metaColors: {
      dark: '#0a0a0d',
      dim: '#18181e',
      'soft-light': '#e1e3e8',
      light: '#f1f2f4',
    },
  },
  {
    id: 'bronze',
    labelKey: 'theme.palBronze',
    label: 'Bronze',
    author: 'RDK.PG',
    version: '1.0.0',
    builtin: true,
    metaColors: {
      dark: '#0c0907',
      dim: '#1c1610',
      'soft-light': '#e8dccd',
      light: '#f6efe5',
    },
  },
  {
    id: 'crimson',
    labelKey: 'theme.palCrimson',
    label: 'Crimson / Armored Red',
    author: 'RDK.PG',
    version: '1.0.0',
    builtin: true,
    metaColors: {
      dark: '#120607',
      dim: '#251014',
      'soft-light': '#efdfe0',
      light: '#f8eeee',
    },
  },
  {
    id: 'deep-blue',
    labelKey: 'theme.palDeepBlue',
    label: 'Deep Blue / Petroleum',
    author: 'RDK.PG',
    version: '1.0.0',
    builtin: true,
    metaColors: {
      dark: '#050a12',
      dim: '#101929',
      'soft-light': '#dde7ef',
      light: '#eef4f7',
    },
  },
  {
    id: 'pastel-pink',
    labelKey: 'theme.palPastelPink',
    label: 'Pastel Pink',
    author: 'RDK.PG',
    version: '1.0.0',
    builtin: true,
    metaColors: {
      dark: '#1a1017',
      dim: '#2c1d28',
      'soft-light': '#f4e5ef',
      light: '#fff5fb',
    },
  },
  {
    id: 'incandescent',
    labelKey: 'theme.palIncandescent',
    label: 'Incandescent Red / Orange',
    author: 'RDK.PG',
    version: '1.0.0',
    builtin: true,
    metaColors: {
      dark: '#160704',
      dim: '#30100a',
      'soft-light': '#f6dfd4',
      light: '#fff1e8',
    },
  },
]);

const ALLOWED_CSS_TOKENS = new Set([
  '--bg-app',
  '--bg-panel',
  '--bg-elev',
  '--bg-hover',
  '--bg-input',
  '--border',
  '--border-strong',
  '--hud-border',
  '--text',
  '--text-dim',
  '--text-muted',
  '--glass-bg',
  '--glass-bg-strong',
  '--glass-bg-soft',
  '--checker-a',
  '--checker-b',
  '--scroll-thumb',
  '--scroll-thumb-hover',
  '--wave-idle',
  '--shadow-md',
  '--shadow-lg',
  '--accent',
  '--accent-bright',
  '--accent-dim',
  '--accent-active-fg',
  '--accent-ink',
  '--accent-border',
  '--focus-ring',
  '--ok',
  '--warn',
  '--err',
  '--ambient-glow',
  '--hud-surface-grad',
  '--hud-bar-grad',
  '--hud-tab-active-grad',
  '--wave-c1',
  '--wave-c2',
  '--wave-c3',
  '--modal-backdrop',
  '--banner-err-bg',
  '--banner-err-fg',
  '--banner-info-bg',
  '--banner-info-fg',
  '--banner-warn-bg',
  '--banner-warn-fg',
]);

const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/i;
const UNSAFE_CSS_VALUE_RE = /[;{}<>\\]|url\s*\(|expression\s*\(|@import/i;
const SAFE_COLOR_VALUE_RE = /^(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?|color-mix|linear-gradient|radial-gradient)\([^;{}<>\\]+\)|[0-9.px\s,-]+(?:rgba?|hsla?)\([^;{}<>\\]+\))$/i;

const registry = new Map(BUILTIN_THEMES.map((item) => [item.id, item]));
const appliedInlineVars = new WeakMap();

export function getToneBaseTheme(tone) {
  return tone === 'light' || tone === 'soft-light' ? 'light' : 'dark';
}

export function normalizeTone(tone, fallbackTheme = 'dark') {
  if (THEME_TONES.includes(tone)) return tone;
  return fallbackTheme === 'light' ? 'light' : 'dark';
}

export function isValidCssTokenValue(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 260) return false;
  if (UNSAFE_CSS_VALUE_RE.test(trimmed)) return false;
  return SAFE_COLOR_VALUE_RE.test(trimmed);
}

function sanitizeTokenMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.startsWith('--') ? k : `--${k}`;
    if (!ALLOWED_CSS_TOKENS.has(key)) continue;
    if (!isValidCssTokenValue(v)) continue;
    out[key] = v.trim();
  }
  return out;
}

function sanitizeMetaColor(raw, fallback) {
  return typeof raw === 'string' && /^#[0-9a-f]{6}$/i.test(raw.trim()) ? raw.trim() : fallback;
}

export function validateThemeDefinition(rawDef) {
  if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) {
    throw new Error('Theme definition must be an object');
  }
  const id = String(rawDef.id || '').trim().toLowerCase();
  if (!SAFE_ID_RE.test(id)) {
    throw new Error('Invalid theme id (use letters, digits, "-" or "_")');
  }
  if (BUILTIN_THEMES.some((t) => t.id === id)) {
    throw new Error(`Cannot override built-in theme "${id}"`);
  }
  const label = String(rawDef.label || id).trim().slice(0, 64);
  const author = String(rawDef.author || 'Custom').trim().slice(0, 64);
  const version = String(rawDef.version || '1.0.0').trim().slice(0, 24);
  const darkTokens = sanitizeTokenMap(rawDef.tokens?.dark || rawDef.dark || rawDef.tokens);
  const lightTokens = sanitizeTokenMap(rawDef.tokens?.light || rawDef.light);

  if (!Object.keys(darkTokens).length && !Object.keys(lightTokens).length) {
    throw new Error('Theme must define at least one valid CSS token');
  }

  const baseDarkMeta = darkTokens['--bg-app'];
  const baseLightMeta = lightTokens['--bg-app'];
  const rawMeta = rawDef.metaColors || {};

  return {
    schema: 'rdk-pg-theme/v1',
    id,
    label,
    labelKey: null,
    author,
    version,
    builtin: false,
    metaColors: {
      dark: sanitizeMetaColor(rawMeta.dark || baseDarkMeta, '#0c0906'),
      dim: sanitizeMetaColor(rawMeta.dim || baseDarkMeta, '#1c150f'),
      'soft-light': sanitizeMetaColor(rawMeta['soft-light'] || baseLightMeta, '#ece3d5'),
      light: sanitizeMetaColor(rawMeta.light || baseLightMeta, '#f7f1e7'),
    },
    defaultTone: normalizeTone(
      rawDef.defaultTone || (Object.keys(lightTokens).length && !Object.keys(darkTokens).length ? 'light' : 'dark')
    ),
    tokens: {
      dark: darkTokens,
      light: lightTokens,
    },
  };
}

export function listThemes() {
  return Array.from(registry.values());
}

export function getTheme(id) {
  return registry.get(String(id || '').trim().toLowerCase()) || registry.get('amber');
}

export function hasTheme(id) {
  return registry.has(String(id || '').trim().toLowerCase());
}

export function registerTheme(rawDef) {
  const def = validateThemeDefinition(rawDef);
  registry.set(def.id, def);
  return def;
}

export function unregisterTheme(id) {
  const key = String(id || '').trim().toLowerCase();
  const entry = registry.get(key);
  if (!entry || entry.builtin) return false;
  return registry.delete(key);
}

export function parseThemeMetadataJson(jsonText) {
  const parsed = JSON.parse(String(jsonText || ''));
  return validateThemeDefinition(parsed);
}

export function isPlotThemePayload(rawDef) {
  return Boolean(
    rawDef &&
    typeof rawDef === 'object' &&
    !Array.isArray(rawDef) &&
    rawDef.tokens &&
    typeof rawDef.tokens === 'object' &&
    !rawDef.tokens.dark &&
    !rawDef.tokens.light &&
    (rawDef.tokens.bg || rawDef.tokens.surface || rawDef.tokens.accent)
  );
}

export function convertPlotThemeToRdkTheme(rawDef) {
  if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) {
    throw new Error('PlotTheme definition must be a JSON object.');
  }
  const tk = rawDef.tokens || {};
  const isLight = rawDef.mode === 'light';
  const bucket = {};
  if (tk.bg) bucket['--bg-app'] = tk.bg;
  if (tk.surface) {
    bucket['--bg-panel'] = tk.surface;
    bucket['--glass-bg-strong'] = tk.surface;
  }
  if (tk.elevatedSurface || tk.surfaceAlt || tk.surface) {
    const elev = tk.elevatedSurface || tk.surfaceAlt || tk.surface;
    bucket['--bg-elev'] = elev;
    bucket['--bg-input'] = tk.bgDeep || elev;
  }
  if (tk.border) {
    bucket['--border'] = tk.border;
    bucket['--border-strong'] = tk.borderStrong || tk.border;
  }
  if (tk.ink || tk.text) bucket['--text'] = tk.ink || tk.text;
  if (tk.mutedText || tk.textMuted) bucket['--text-dim'] = tk.mutedText || tk.textMuted;
  if (tk.accent) {
    bucket['--accent'] = tk.accent;
    bucket['--accent-bright'] = tk.accent;
  }
  if (tk.accentFg) bucket['--accent-active-fg'] = tk.accentFg;
  if (tk.highlight || tk.accentSoft) bucket['--accent-dim'] = tk.highlight || tk.accentSoft;
  if (tk.ring) bucket['--focus-ring'] = tk.ring;

  const idSeed = String(rawDef.id || rawDef.name || 'plot-theme')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-');
  const safeId = BUILTIN_THEMES.some((t) => t.id === idSeed) ? `plot-${idSeed}` : idSeed;
  return validateThemeDefinition({
    id: safeId || 'plot-custom',
    label: rawDef.label || rawDef.name || safeId,
    author: rawDef.author || 'PLOTSuite',
    version: rawDef.version || '1.0.0',
    defaultTone: isLight ? 'light' : 'dark',
    metaColors: isLight
      ? { 'soft-light': tk.bg || '#f6efe5', light: tk.bg || '#f6efe5' }
      : { dark: tk.bg || '#0c0906', dim: tk.surface || tk.bg || '#1c150f' },
    tokens: isLight ? { light: bucket, dark: {} } : { dark: bucket, light: {} },
  });
}

export function parseAnyThemeJson(rawOrText) {
  const parsed = typeof rawOrText === 'string' ? JSON.parse(rawOrText) : rawOrText;
  if (isPlotThemePayload(parsed)) {
    return convertPlotThemeToRdkTheme(parsed);
  }
  return validateThemeDefinition(parsed);
}

export function getMetaThemeColor(paletteId, tone = 'dark') {
  const def = getTheme(paletteId);
  const safeTone = normalizeTone(tone);
  return def.metaColors?.[safeTone] || def.metaColors?.[getToneBaseTheme(safeTone)] || '#0c0906';
}

export function clearCustomThemeVariables(rootEl) {
  if (!rootEl?.style) return;
  const prev = appliedInlineVars.get(rootEl);
  if (!prev) return;
  for (const prop of prev) {
    rootEl.style.removeProperty(prop);
  }
  appliedInlineVars.delete(rootEl);
}

export function applyCustomThemeVariables(rootEl, themeDef, tone = 'dark') {
  clearCustomThemeVariables(rootEl);
  if (!rootEl?.style || !themeDef || themeDef.builtin) return;
  const base = getToneBaseTheme(tone);
  const tokenMap = (themeDef.tokens?.[base] && Object.keys(themeDef.tokens[base]).length)
    ? themeDef.tokens[base]
    : (themeDef.tokens?.dark || themeDef.tokens?.light || {});

  // Apply base tokens into --p-* slots where tone rules consume them, and directly otherwise.
  const pSlotMap = {
    '--bg-app': '--p-bg-app',
    '--bg-panel': '--p-bg-panel',
    '--bg-elev': '--p-bg-elev',
    '--bg-hover': '--p-bg-hover',
    '--bg-input': '--p-bg-input',
    '--glass-bg-strong': '--p-glass-strong',
    '--glass-bg-soft': '--p-glass-soft',
    '--checker-a': '--p-checker-a',
    '--checker-b': '--p-checker-b',
    '--wave-idle': '--p-wave-idle',
  };

  const written = [];
  for (const [prop, val] of Object.entries(tokenMap)) {
    if (!ALLOWED_CSS_TOKENS.has(prop) || !isValidCssTokenValue(val)) continue;
    if (pSlotMap[prop]) {
      rootEl.style.setProperty(pSlotMap[prop], val);
      written.push(pSlotMap[prop]);
    } else {
      rootEl.style.setProperty(prop, val);
      written.push(prop);
    }
  }
  if (written.length) {
    appliedInlineVars.set(rootEl, written);
  }
}

export function sanitizeBannerCssUrl(rawUrl, sanitizeSafeUrlFn) {
  if (!rawUrl || typeof sanitizeSafeUrlFn !== 'function') return '';
  const safe = sanitizeSafeUrlFn(rawUrl, { allowRelative: false });
  if (!safe) return '';
  if (/["'()\\\r\n]/.test(safe)) return '';
  return safe;
}

export function installGlobalThemeApi(handlers = {}) {
  const api = {
    version: '1.0.0',
    schema: 'rdk-pg-theme/v1',
    tones: [...THEME_TONES],
    allowedTokens: Array.from(ALLOWED_CSS_TOKENS),
    list: () => listThemes().map((item) => ({ ...item })),
    get: (id) => {
      const found = registry.get(String(id || '').trim().toLowerCase());
      return found ? { ...found } : null;
    },
    register: (def, options = {}) => {
      const registered = registerTheme(def);
      handlers.onRegistryChange?.(registered, 'register');
      if (options?.apply) handlers.onApply?.(registered.id, options.tone);
      return registered;
    },
    unregister: (id) => {
      const removed = unregisterTheme(id);
      if (removed) handlers.onRegistryChange?.({ id }, 'unregister');
      return removed;
    },
    loadJson: (jsonText, options = {}) => {
      const def = parseAnyThemeJson(jsonText);
      const registered = registerTheme(def);
      handlers.onRegistryChange?.(registered, 'register');
      if (options?.apply !== false) handlers.onApply?.(registered.id, options.tone);
      return registered;
    },
    loadPlotTheme: (rawOrText, options = {}) => {
      const def = parseAnyThemeJson(rawOrText);
      const registered = registerTheme(def);
      handlers.onRegistryChange?.(registered, 'register');
      if (options?.apply !== false) handlers.onApply?.(registered.id, options.tone || registered.defaultTone);
      return registered;
    },
    apply: (paletteId, tone) => handlers.onApply?.(paletteId, tone),
    setTone: (tone) => handlers.onSetTone?.(tone),
    getState: () => handlers.onGetState?.() || null,
  };
  if (typeof window !== 'undefined') {
    window.RDKThemeAPI = api;
  }
  return api;
}
