/**
 * Zero-build shell fragment loader for RDK.PG (GitHub Pages safe).
 * Fetches and injects the SVG icon sprite and modal dialogs before dynamically
 * importing app.js so all DOM IDs and <use href="#i-*"> refs exist prior to boot.
 */
const SPRITE_URL = new URL('../icons/sprite.svg', import.meta.url);
const MODALS_URL = new URL('../partials/modals.html', import.meta.url);

async function fetchText(url) {
  const res = await fetch(url.href, { cache: 'default' });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} loading shell fragment: ${url.pathname}`);
  }
  return res.text();
}

function waitForBodyReady() {
  if (document.body && document.readyState !== 'loading') return Promise.resolve();
  return new Promise((resolve) => {
    document.addEventListener('DOMContentLoaded', () => resolve(), { once: true });
  });
}

function injectSvgSprite(svgMarkup) {
  if (document.querySelector('svg.svg-sprite')) return;
  const doc = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() !== 'svg' || root.querySelector('parsererror')) {
    throw new Error('Invalid SVG sprite markup.');
  }
  document.body.prepend(document.importNode(root, true));
}

function injectModals(htmlMarkup) {
  const host = document.getElementById('rdk-modals-root') || document.body;
  if (document.getElementById('module-modal')) return;
  const doc = new DOMParser().parseFromString(htmlMarkup, 'text/html');
  const nodes = Array.from(doc.body.childNodes);
  const frag = document.createDocumentFragment();
  for (const node of nodes) {
    frag.appendChild(document.importNode(node, true));
  }
  host.appendChild(frag);
}

async function bootstrapShell() {
  try {
    const [, svgMarkup, modalsMarkup] = await Promise.all([
      waitForBodyReady(),
      fetchText(SPRITE_URL),
      fetchText(MODALS_URL),
    ]);
    injectSvgSprite(svgMarkup);
    injectModals(modalsMarkup);
    await import('../app.js');
  } catch (err) {
    console.error('[RDK.PG] Shell bootstrap failed:', err);
    document.documentElement.classList.remove('rdk-i18n-pending', 'rdk-boot-pending', 'rdk-boot-entering');
    const banner = document.getElementById('status-banner');
    if (banner) {
      banner.hidden = false;
      banner.dataset.kind = 'error';
      banner.textContent = `Shell load error: ${err?.message || err}`;
    }
  }
}

bootstrapShell();
