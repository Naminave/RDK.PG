const STORAGE_KEY = 'rdk.pg.language';
const CATALOG_CACHE_PREFIX = `${STORAGE_KEY}.catalog.`;
const SUPPORTED_LANGUAGES = ['en', 'es', 'pt-BR'];
let translations = {};

export function getPreferredLanguage() {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (SUPPORTED_LANGUAGES.includes(saved)) return saved;
  const browserLanguage = (navigator.language || 'es').toLowerCase();
  if (browserLanguage.startsWith('pt')) return 'pt-BR';
  return browserLanguage.startsWith('en') ? 'en' : 'es';
}

export function t(key, fallback = key) {
  return typeof translations[key] === 'string' ? translations[key] : fallback;
}

export function localizeDocument(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]')) {
    const val = translations[el.dataset.i18n];
    if (typeof val !== 'string') continue;
    const textNode = [...el.childNodes].find(n => n.nodeType === Node.TEXT_NODE);
    if (textNode) textNode.nodeValue = val;
    else el.textContent = val;
  }
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
    const val = translations[el.dataset.i18nPlaceholder];
    if (typeof val === 'string') el.setAttribute('placeholder', val);
  }
  for (const el of root.querySelectorAll('[data-i18n-title]')) {
    const val = translations[el.dataset.i18nTitle];
    if (typeof val === 'string') el.setAttribute('title', val);
  }
  for (const el of root.querySelectorAll('[data-i18n-aria-label]')) {
    const val = translations[el.dataset.i18nAriaLabel];
    if (typeof val === 'string') el.setAttribute('aria-label', val);
  }
  if (translations['language.code']) document.documentElement.lang = translations['language.code'];
  if (translations['page.title']) document.title = translations['page.title'];
}

function preloadCachedLanguage() {
  try {
    const language = getPreferredLanguage();
    const rawCatalog = localStorage.getItem(`${CATALOG_CACHE_PREFIX}${language}`);
    if (!rawCatalog) return;
    const catalog = JSON.parse(rawCatalog);
    if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) {
      throw new Error(`Invalid cached locale catalog: ${language}`);
    }
    translations = catalog;
    localizeDocument(document);
    const picker = document.getElementById('lang-picker');
    if (picker) picker.value = language;
    document.documentElement.classList.remove('rdk-i18n-pending');
  } catch (error) {
    console.warn('Could not preload the cached RDK.PG locale.', error);
  }
}

preloadCachedLanguage();

export async function setLanguage(lang) {
  const normalized = SUPPORTED_LANGUAGES.includes(lang) ? lang : 'es';
  const res = await fetch(`./locales/${normalized}.json`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Failed to load locale ${normalized} (${res.status})`);
  const catalog = await res.json();
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) {
    throw new Error(`Invalid locale catalog: ${normalized}`);
  }
  translations = catalog;
  localizeDocument(document);
  const picker = document.getElementById('lang-picker');
  if (picker) picker.value = normalized;
  try {
    localStorage.setItem(`${CATALOG_CACHE_PREFIX}${normalized}`, JSON.stringify(catalog));
  } catch (error) {
    console.warn(`Could not cache the ${normalized} locale.`, error);
  }
  localStorage.setItem(STORAGE_KEY, normalized);
  document.dispatchEvent(new CustomEvent('rdk-language-changed', { detail: { language: normalized } }));
  return normalized;
}
