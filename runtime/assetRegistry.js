/**
 * Unified Asset Registry for RDK.PG (V2/V3 modules — PLAY / PLOT normalized).
 * Aggregates assets from:
 *   - Modules exposing session.listUnifiedAssets() (PLOTSuite + PSX V3 unified contract)
 *   - Modules exposing session.listAssets() array or typed accessors (listS3D, listM3D, listWEC, listSfxBanks, loadImages)
 */

async function loadImageCanvasFromDataUrl(dataUrl) {
  if (!dataUrl || typeof document === 'undefined' || typeof Image === 'undefined') return null;
  return await new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const cvs = document.createElement('canvas');
      cvs.width = img.naturalWidth || img.width || 1;
      cvs.height = img.naturalHeight || img.height || 1;
      cvs.getContext('2d').drawImage(img, 0, 0);
      resolve(cvs);
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

export async function buildUnifiedAssetCatalog(session, cachedImages = null) {
  if (!session) return { assets: [], images: [], sources: ['Resources'] };

  const assets = [];
  const sources = new Set(['Resources']);
  const bgSession = session?.raw || session;
  const deferSlowImages = Array.isArray(cachedImages) && cachedImages.length === 0;

  // V3 Unified hook: PSX modules return lazy getThumbnail() callbacks; PLOTSuite returns complete items.
  if (typeof bgSession?.listUnifiedAssets === 'function') {
    try {
      const list = await bgSession.listUnifiedAssets();
      if (Array.isArray(list) && list.length) {
        const imgs = [];
        for (const a of list) {
          const src = a.source || 'Resources';
          sources.add(src);
          let cvs = a.canvas || null;
          if (!cvs && a.kind === 'image' && a.ref?.dataUrl && !deferSlowImages) {
            cvs = await loadImageCanvasFromDataUrl(a.ref.dataUrl);
            if (cvs && a.ref && typeof a.ref === 'object') a.ref.canvas = cvs;
          }
          const item = {
            id: a.id || `${a.kind}:${a.name}`,
            kind: a.kind || 'misc',
            format: String(a.format || a.ext || a.kind || '').toUpperCase(),
            source: src,
            name: a.name || a.label || a.id,
            meta: a.meta || '',
            badge: a.badge || '',
            warn: Boolean(a.warn),
            role: a.role || 'play',
            ref: a.ref ?? a,
            canvas: cvs,
            wide: Boolean(a.wide),
            ...(a.spriteAnim ? { spriteAnim: a.spriteAnim } : {}),
            ...(a.clutCount ? { clutCount: a.clutCount, clutIndex: a.clutIndex || 0, renderClut: a.renderClut || null } : {}),
            getThumbnail: null,
          };
          const rawGetThumb = typeof a.getThumbnail === 'function' ? a.getThumbnail : null;
          item.getThumbnail = rawGetThumb
            ? async () => {
                if (item.canvas) return item.canvas;
                const res = await rawGetThumb();
                if (!res) return null;
                if (typeof res === 'object' && 'canvas' in res && res.canvas) {
                  item.canvas = res.canvas;
                  if (res.meta) item.meta = res.meta;
                  if (res.spriteAnim) item.spriteAnim = res.spriteAnim;
                  if (res.clutCount) {
                    item.clutCount = res.clutCount;
                    item.clutIndex = res.clutIndex || 0;
                    item.renderClut = res.renderClut || null;
                  }
                  if (res.wide !== undefined) item.wide = Boolean(res.wide);
                  if (item.ref && typeof item.ref === 'object') {
                    item.ref.canvas = res.canvas;
                    if (res.spriteAnim) item.ref.spriteAnim = res.spriteAnim;
                    if (res.clutCount) {
                      item.ref.clutCount = res.clutCount;
                      item.ref.clutIndex = res.clutIndex || 0;
                      item.ref.renderClut = res.renderClut || null;
                    }
                  }
                  return res.canvas;
                }
                if (typeof res === 'object' && typeof res.getContext === 'function') {
                  item.canvas = res;
                  if (item.ref && typeof item.ref === 'object' && !item.ref.canvas) item.ref.canvas = res;
                }
                return res;
              }
            : (a.kind === 'image' && a.ref?.dataUrl
              ? async () => item.canvas || await loadImageCanvasFromDataUrl(a.ref.dataUrl)
              : null);
          assets.push(item);
          if (item.kind === 'image' && item.canvas) imgs.push(item);
        }
        return { assets, images: imgs, sources: [...sources] };
      }
    } catch {
      // Fall through cleanly to modular container adapter
    }
  }

  // Generic V2/V3 array listAssets() hook (when present)
  if (typeof bgSession?.listAssets === 'function') {
    try {
      const list = await bgSession.listAssets();
      if (Array.isArray(list) && list.length) {
        const imgs = [];
        for (const a of list) {
          const src = a.source || 'Resources';
          sources.add(src);
          const item = {
            id: a.id || `${a.kind}:${a.name}`,
            kind: a.kind || 'misc',
            format: String(a.format || a.ext || a.kind || '').toUpperCase(),
            source: src,
            name: a.name || a.label || a.id,
            meta: a.meta || '',
            badge: a.badge || '',
            warn: Boolean(a.warn),
            role: a.role || 'play',
            ref: a.ref ?? a,
            canvas: a.canvas || null,
            wide: Boolean(a.wide),
            getThumbnail: typeof a.getThumbnail === 'function' ? a.getThumbnail : null,
          };
          assets.push(item);
          if (item.kind === 'image' && item.canvas) imgs.push(item);
        }
        return { assets, images: imgs, sources: [...sources] };
      }
    } catch {
      // Fall through cleanly to typed accessors
    }
  }

  // Modular V2/V3 container adapters (S3D, M3D, WEC, TIM/RAW, SGD, BS, STR, DEMO)
  for (const entry of (session.listS3D?.() || [])) {
    const name = typeof entry === 'string' ? entry : (entry?.name || entry?.path || '');
    if (!name) continue;
    const rawFormat = typeof entry === 'object' && entry?.format
      ? String(entry.format).replace(/^\./, '').toUpperCase()
      : 'S3D';
    const referenced = typeof session.isS3DReferencedByWec === 'function'
      ? Boolean(session.isS3DReferencedByWec(name))
      : !Boolean(session.isS3DUnused?.(name));
    const unreferenced = !referenced;
    assets.push({
      id: `s3d:${name}`,
      kind: 'model3d',
      format: rawFormat,
      source: 'Resources',
      name,
      meta: unreferenced ? 'Not referenced in available .WEC files' : 'Referenced by .WEC',
      badge: unreferenced ? 'NO WEC REF' : `.${rawFormat}`,
      warn: false,
      role: 'play',
      ref: name,
    });
  }

  for (const p of (session.listPackedS3D?.() || [])) {
    if (!p?.id) continue;
    const src = p.parentName || 'Containers';
    sources.add(src);
    assets.push({
      id: `s3d:${p.id}`,
      kind: 'model3d',
      format: 'S3D',
      source: src,
      name: p.id,
      meta: p.bytes
        ? `Packed S3D · ${src} #${p.ordinal} (${p.bytes} B)`
        : `Packed S3D member (${src} #${p.ordinal})`,
      badge: 'PACKED',
      warn: false,
      role: 'play',
      ref: p.id,
    });
  }

  for (const item of (session.listM3D?.() || [])) {
    const m3aTrackCount = Number(Boolean(item.actorInfo?.eyes_m3a))
      + Number(Boolean(item.actorInfo?.mouth_m3a))
      + (item.actorInfo?.m3a_tracks?.length || 0);
    const hasM3A = m3aTrackCount > 0;
    assets.push({
      id: `m3d:${item.key || item.label}`,
      kind: 'anim3d',
      format: hasM3A ? 'M3A' : 'M3D',
      source: 'Resources',
      name: item.label || item.key,
      meta: hasM3A ? `Animated mesh · ${m3aTrackCount} M3A track${m3aTrackCount === 1 ? '' : 's'}` : 'Animated mesh',
      badge: hasM3A ? '.M3D/A' : '.M3D',
      role: 'play',
      ref: item,
    });
  }

  for (const entry of (session.listWEC?.() || [])) {
    const stem = entry.name.replace(/\.WEC$/i, '');
    assets.push({
      id: `wec:${entry.name}`,
      kind: 'level',
      format: 'WEC',
      source: 'Resources',
      name: stem,
      meta: 'Level container',
      badge: '.WEC',
      ref: entry,
    });
  }

  const images = Array.isArray(cachedImages)
    ? cachedImages
    : (bgSession.loadImages ? (await bgSession.loadImages()) || [] : []);

  for (const img of images) {
    const subFmt = (img.kind || 'TIM').toUpperCase();
    assets.push({
      id: `img:${img.name}:${img.kind || ''}`,
      kind: 'image',
      format: subFmt,
      source: 'Resources',
      name: img.name || 'Image',
      meta: img.meta || `${img.canvas?.width || 0}×${img.canvas?.height || 0}`,
      badge: subFmt,
      ref: img,
      canvas: img.canvas || null,
      wide: Boolean(img.wide),
      ...(img.spriteAnim ? { spriteAnim: img.spriteAnim } : {}),
    });
  }

  const sfxBanks = session.listSfxBanks ? await session.listSfxBanks() : [];
  for (const bank of (sfxBanks || [])) {
    assets.push({
      id: `sfx:${bank.name}`,
      kind: 'audio',
      format: 'ADPCM',
      source: 'Resources',
      name: bank.name,
      meta: 'SPU ADPCM bank',
      badge: '.SGD',
      ref: bank,
    });
  }

  // UI screens (.BS) — decoded lazily for thumbnails and opened in shared 2D Image Lightbox
  if (typeof bgSession.listBsScreens === 'function') {
    try {
      const screens = (await bgSession.listBsScreens()) || [];
      for (const s of screens) {
        assets.push({
          id: `bs:${s.path || s.name}`,
          kind: 'ui',
          format: 'BS',
          source: 'Resources',
          name: s.name || s.key || 'screen.bs',
          meta: s.meta || 'MDEC BS screen',
          badge: '.BS',
          ref: s,
          getThumbnail: typeof bgSession.decodeBsScreen === 'function'
            ? async () => {
                const res = await bgSession.decodeBsScreen(s);
                return res?.canvas || null;
              }
            : null,
        });
      }
    } catch { /* ignore optional hook failure */ }
  }

  // Demo Input recordings (.TXT) categorized under Scripts (not UI)
  if (typeof bgSession.listDemoInputs === 'function') {
    try {
      const demos = (await bgSession.listDemoInputs()) || [];
      for (const d of demos) {
        assets.push({
          id: `demo:${d.path || d.name}`,
          kind: 'script',
          format: 'INPUT',
          source: 'Resources',
          name: d.name || d.path || 'DEMO',
          meta: d.frameBytes ? `Input script · ${d.frameBytes} B/frame` : 'Input script',
          badge: 'INPUT',
          subType: 'demo',
          ref: d,
        });
      }
    } catch { /* ignore optional hook failure */ }
  }

  // FMV Videos (.STR) with lazy poster-frame thumbnails
  if (typeof bgSession.listVideos === 'function') {
    try {
      const videos = (await bgSession.listVideos()) || [];
      for (const v of videos) {
        const parts = [];
        if (v.width && v.height) parts.push(`${v.width}×${v.height}`);
        if (v.frameCount) parts.push(`${v.frameCount}f`);
        if (v.audioChannels) parts.push(v.audioChannels === 1 ? 'Mono' : 'Stereo');
        assets.push({
          id: `str:${v.path || v.name}`,
          kind: 'video',
          format: 'STR',
          source: 'Resources',
          name: v.name || v.path || 'video.str',
          meta: parts.join(' · ') || 'FMV video',
          badge: '.STR',
          ref: v,
          getThumbnail: typeof bgSession.decodeVideoFrame === 'function'
            ? async () => {
                const res = await bgSession.decodeVideoFrame(v, 0);
                return res?.canvas || null;
              }
            : null,
        });
      }
    } catch { /* ignore optional hook failure */ }
  }

  return { assets, images, sources: [...sources] };
}
