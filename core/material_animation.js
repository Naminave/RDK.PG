/**
 * Neutral material-track & 2D sprite animation contracts for RDK.PG host.
 * Format-specific UV orders, expression tables, and blink timings belong in
 * platform/engine modules (e.g. RDK.PG.Modules/psx/engines/warthog/warthog_m3a.js)
 * and are supplied via session hooks.
 */

export function shouldAdvanceAnimation(model, materialTracks = [], shouldAdvanceHook = null) {
  if (typeof shouldAdvanceHook === 'function') {
    return Boolean(shouldAdvanceHook(model, materialTracks));
  }
  return model?.nFrames > 1
    || (Array.isArray(materialTracks) && materialTracks.some((track) => {
      const data = track?.data ?? track?.m3a;
      return data?.nFrames > 1;
    }));
}

export function applyFaceFramePatches(faceGroup, patches, onMaterialChange) {
  if (!faceGroup || !Array.isArray(patches) || !patches.length) return;
  if (typeof onMaterialChange !== 'function') {
    throw new TypeError('Frame patch application requires a material-change callback.');
  }
  for (const patch of patches) {
    const face = faceGroup.faces.get(patch.faceKey);
    if (!face) continue;
    const uv = patch.uvNormalized;
    const uvTarget = face.uvArr || face.uv;
    if (!uvTarget) continue;
    for (let i = 0; i < uv.length; i++) {
      uvTarget[i] = uv[i];
    }
    face.geo.attributes.uv.needsUpdate = true;
    const pg = patch.pg & 0x1F;
    if (pg !== face.def.pg || patch.clut !== face.def.clut) {
      face.def.pg = pg;
      face.def.clut = patch.clut;
      face.mesh.userData.psxMat = { pg, clut: patch.clut, semi: face.def.semi };
      onMaterialChange(face, pg, patch.clut);
    }
  }
}

export function applyMaterialTrackFrame(faceGroup, trackData, frameIdx, onMaterialChange, options = {}) {
  if (!faceGroup || !trackData || !trackData.frames?.length) return;
  if (typeof onMaterialChange !== 'function') {
    throw new TypeError('Material track frame application requires a material-change callback.');
  }
  if (typeof options.getPatches === 'function') {
    applyFaceFramePatches(faceGroup, options.getPatches(trackData, frameIdx), onMaterialChange);
    return;
  }
  const fi = Math.max(0, Math.min(trackData.frames.length - 1, frameIdx));
  const texSize = Number.isFinite(options.textureSize) && options.textureSize > 0 ? options.textureSize : 256;
  const quadUvOrder = Array.isArray(options.quadUvOrder) && options.quadUvOrder.length === 6
    ? options.quadUvOrder
    : [0, 1, 2, 0, 2, 3];
  const triUvOrder = Array.isArray(options.triUvOrder) && options.triUvOrder.length === 3
    ? options.triUvOrder
    : [0, 1, 2];
  const patches = [];
  for (const record of trackData.frames[fi] || []) {
    patches.push({
      faceKey: `t:${record.polyIdx}`,
      pg: record.pg & 0x1F,
      clut: record.clut,
      uvNormalized: triUvOrder.flatMap((idx) => {
        const [u, v] = record.uv[idx];
        return [(u + 0.5) / texSize, 1 - (v + 0.5) / texSize];
      }),
    });
  }
  for (const record of trackData.quadFrames?.[fi] || []) {
    patches.push({
      faceKey: `q:${record.polyIdx}`,
      pg: record.pg & 0x1F,
      clut: record.clut,
      uvNormalized: quadUvOrder.flatMap((idx) => {
        const [u, v] = record.uv[idx];
        return [(u + 0.5) / texSize, 1 - (v + 0.5) / texSize];
      }),
    });
  }
  applyFaceFramePatches(faceGroup, patches, onMaterialChange);
}

/**
 * Neutral 2D sprite animation contract normalizer.
 * Accepts engine-agnostic frame sequences (.SPR, .ANM, flipbooks, sprite sheets)
 * and returns a normalized descriptor consumable by RdkViewport2D.
 */
export function normalizeSpriteAnimation(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawFrames = Array.isArray(raw.frames) ? raw.frames : [];
  if (!rawFrames.length) return null;
  const fps = Number.isFinite(raw.fps) && raw.fps > 0 ? Number(raw.fps) : 12;
  const defaultDurationMs = Math.round(1000 / fps);
  const frames = rawFrames
    .filter((frame) => frame && typeof frame === 'object')
    .map((frame) => {
      const w = Number.isFinite(frame.w) && frame.w > 0 ? frame.w : Number(frame.width) || 0;
      const h = Number.isFinite(frame.h) && frame.h > 0 ? frame.h : Number(frame.height) || 0;
      const durationMs = Number.isFinite(frame.durationMs) && frame.durationMs > 0
        ? Number(frame.durationMs)
        : defaultDurationMs;
      return {
        x: Number.isFinite(frame.x) ? frame.x : 0,
        y: Number.isFinite(frame.y) ? frame.y : 0,
        w,
        h,
        offsetX: Number.isFinite(frame.offsetX) ? frame.offsetX : 0,
        offsetY: Number.isFinite(frame.offsetY) ? frame.offsetY : 0,
        durationMs,
        canvas: frame.canvas || null,
      };
    })
    .filter((frame) => frame.w > 0 && frame.h > 0);
  if (!frames.length) return null;
  return {
    id: String(raw.id || 'sprite-anim'),
    atlasCanvas: raw.atlasCanvas || raw.canvas || null,
    fps,
    loop: raw.loop !== false,
    frames,
  };
}
