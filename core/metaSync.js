/**
 * Client-side SEO, OpenGraph, Twitter Card & Schema.org JSON-LD Synchronizer for RDK.PG.
 * Ported from RDK Hub's rdkMetaSync architecture (zero-build ES module).
 */

const DEFAULTS = {
  es: {
    title: 'RDK.PG — PlayGround Modular',
    description: 'Workbench modular en navegador para inspeccionar modelos 3D, texturas 2D y audio de formatos de disco mediante configuraciones y módulos ES.',
    siteName: 'RDK.PG PlayGround',
    ogLocale: 'es_LA',
  },
  en: {
    title: 'RDK.PG — Modular PlayGround',
    description: 'Modular browser workbench for inspecting 3D, 2D, and audio assets from retro game disc formats using declarative configs and ES module parsers.',
    siteName: 'RDK.PG PlayGround',
    ogLocale: 'en_US',
  },
  'pt-BR': {
    title: 'RDK.PG — PlayGround Modular',
    description: 'Ambiente modular no navegador para inspecionar modelos 3D, texturas 2D e áudio de formatos de disco usando configurações e módulos ES.',
    siteName: 'RDK.PG PlayGround',
    ogLocale: 'pt_BR',
  },
};

function sanitizeHttpUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('//')) return '';
  try {
    const parsed = new URL(trimmed, window.location.href);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.href;
    }
  } catch {
    return '';
  }
  return '';
}

function upsertMeta(attrName, attrValue, content) {
  if (typeof document === 'undefined' || !document.head) return;
  let el = document.head.querySelector(`meta[${attrName}="${attrValue}"]`);
  if (!el) {
    el = document.createElement('meta');
    el.setAttribute(attrName, attrValue);
    document.head.appendChild(el);
  }
  el.setAttribute('content', content);
}

function upsertCanonical(href) {
  if (typeof document === 'undefined' || !document.head) return;
  let link = document.head.querySelector('link[rel="canonical"]');
  if (!link) {
    link = document.createElement('link');
    link.setAttribute('rel', 'canonical');
    document.head.appendChild(link);
  }
  link.setAttribute('href', href);
}

function truncateDescription(text, max = 160) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 3).trim()}...`;
}

class RdkMetaSync {
  constructor() {
    this._lastKey = '';
  }

  resolveSocialImage(config) {
    const candidate = config?.cover_url || config?.backdrop_url || config?.icon_url || '';
    const safeCandidate = sanitizeHttpUrl(candidate);
    if (safeCandidate) {
      return {
        url: safeCandidate,
        type: /\.jpe?g(\?|$)/i.test(safeCandidate) ? 'image/jpeg' : 'image/png',
      };
    }
    try {
      return {
        url: new URL('./icons/pwa-512x512.png', window.location.href).href,
        type: 'image/png',
      };
    } catch {
      return { url: '', type: 'image/png' };
    }
  }

  sync({ lang = 'es', config = null, assetName = '', assetKind = '' } = {}) {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const locale = Object.prototype.hasOwnProperty.call(DEFAULTS, lang) ? lang : 'es';
    const base = DEFAULTS[locale];
    const cleanUrl = `${window.location.origin}${window.location.pathname}${window.location.search}`;

    let title = base.title;
    let description = base.description;

    if (config && typeof config === 'object') {
      const gameTitle = String(config.title || config.game_id || '').trim();
      const platform = String(config.platform || '').trim().toUpperCase();
      const prefix = assetName && assetName !== 'scene' ? `${assetName} · ` : '';
      if (gameTitle) {
        title = `${prefix}${gameTitle}${platform ? ` (${platform})` : ''} — RDK.PG`;
      }
      const cfgDesc = typeof config.description === 'string' && config.description.trim()
        ? config.description.trim()
        : (typeof config.summary === 'string' && config.summary.trim() ? config.summary.trim() : '');
      if (cfgDesc) {
        description = truncateDescription(cfgDesc, 160);
      } else if (gameTitle) {
        description = locale === 'en'
          ? `Inspect 3D models, textures, and audio assets for ${gameTitle}${platform ? ` (${platform})` : ''} in RDK.PG PlayGround.`
          : locale === 'pt-BR'
            ? `Inspecione modelos 3D, texturas e faixas de áudio de ${gameTitle}${platform ? ` (${platform})` : ''} no RDK.PG PlayGround.`
            : `Inspecciona modelos 3D, texturas y pistas de audio de ${gameTitle}${platform ? ` (${platform})` : ''} en RDK.PG PlayGround.`;
      }
    } else if (assetName && assetName !== 'scene') {
      title = `${assetName} — RDK.PG`;
    }

    const image = this.resolveSocialImage(config);
    const key = `${lang}|${title}|${description}|${cleanUrl}|${image.url}|${assetKind}`;
    if (key === this._lastKey) return;
    this._lastKey = key;

    document.title = title;
    upsertCanonical(cleanUrl);
    upsertMeta('name', 'description', description);

    upsertMeta('property', 'og:type', 'website');
    upsertMeta('property', 'og:site_name', base.siteName);
    upsertMeta('property', 'og:locale', base.ogLocale);
    upsertMeta('property', 'og:url', cleanUrl);
    upsertMeta('property', 'og:title', title);
    upsertMeta('property', 'og:description', description);
    if (image.url) {
      upsertMeta('property', 'og:image', image.url);
      upsertMeta('property', 'og:image:type', image.type);
      upsertMeta('property', 'og:image:alt', title);
    }

    upsertMeta('name', 'twitter:card', 'summary_large_image');
    upsertMeta('name', 'twitter:title', title);
    upsertMeta('name', 'twitter:description', description);
    if (image.url) {
      upsertMeta('name', 'twitter:image', image.url);
      upsertMeta('name', 'twitter:image:alt', title);
    }

    const jsonLdEl = document.getElementById('rdk-jsonld');
    if (jsonLdEl) {
      const publisherName =
        (typeof config?.publisher === 'string' && config.publisher.trim()) ||
        (typeof config?.developer === 'string' && config.developer.trim()) ||
        (typeof config?.author === 'string' && config.author.trim()) ||
        'Naminave / RDK PlayGround';
      jsonLdEl.textContent = JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'WebApplication',
        name: config?.title ? `${config.title} — RDK.PG` : 'RDK.PG PlayGround',
        url: cleanUrl,
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Web Browser',
        description,
        ...(image.url ? { image: image.url } : {}),
        offers: {
          '@type': 'Offer',
          price: '0',
          priceCurrency: 'USD',
        },
        publisher: {
          '@type': 'Organization',
          name: publisherName,
        },
      });
    }
  }
}

export const metaSync = new RdkMetaSync();
