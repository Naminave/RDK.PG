/**
 * On-demand Export Utilities for RDK.PG Editor / Asset Pipeline.
 * - GLB (.glb): embeds real PNG textures via Three.js GLTFExporter (when passed a textured clone).
 * - OBJ+MTL (.zip): writes model.obj + model.mtl + tex_N.png bundled via lazy fflate@0.8.2 (jsDelivr).
 *   Plain .obj fallback is also available when a mesh has no textures.
 * - Zero startup cost; 100% GitHub Pages compatible.
 */

import { WebmMuxer, patchWebmSeekable } from './webmMuxer.js';
import { AviMjpegMuxer, parseWavPcm16 } from './aviMuxer.js';

export function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function sanitizePart(name, fallback = 'asset') {
  return String(name || fallback).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || fallback;
}

async function imageToPngUint8(image) {
  if (!image) return null;
  let canvas = image;
  if (!(image instanceof HTMLCanvasElement)) {
    const w = image.width || image.videoWidth || 0;
    const h = image.height || image.videoHeight || 0;
    if (!w || !h) return null;
    canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').drawImage(image, 0, 0, w, h);
  }
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return null;
  return new Uint8Array(await blob.arrayBuffer());
}

export async function exportCanvasToPng(canvas, filename = 'texture.png') {
  if (!canvas) throw new Error('No canvas to export');
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG export failed'))), 'image/png');
  });
  triggerBlobDownload(blob, filename);
  return true;
}

export async function exportObject3DToGlb(object3D, filename = 'model.glb') {
  if (!object3D) throw new Error('No 3D object loaded');
  const { GLTFExporter } = await import('three/addons/exporters/GLTFExporter.js');
  const exporter = new GLTFExporter();
  const buffer = await new Promise((resolve, reject) => {
    exporter.parse(
      object3D,
      (res) => resolve(res),
      (err) => reject(err || new Error('GLB export failed')),
      { binary: true, embedImages: true }
    );
  });
  triggerBlobDownload(new Blob([buffer], { type: 'model/gltf-binary' }), filename);
  return { filename, embeddedTextures: true };
}

export async function exportObject3DToObj(object3D, filename = 'model.obj') {
  if (!object3D) throw new Error('No 3D object loaded');
  const { OBJExporter } = await import('three/addons/exporters/OBJExporter.js');
  const exporter = new OBJExporter();
  const text = exporter.parse(object3D);
  triggerBlobDownload(new Blob([text], { type: 'text/plain;charset=utf-8' }), filename);
  return { filename, embeddedTextures: false };
}

/**
 * Exports a Three.js Object3D as a textured OBJ+MTL+PNG bundle (.zip).
 * Writes flat paths (model.obj, model.mtl, tex_N.png) for universal Blender / Unity / Godot import.
 * Falls back to plain .obj if the object contains no textures.
 */
export async function exportObject3DToObjZip(object3D, baseName = 'model') {
  if (!object3D) throw new Error('No 3D object loaded');
  object3D.updateMatrixWorld(true);

  const safeBase = sanitizePart(baseName.replace(/\.(obj|zip|glb)$/i, ''), 'model');
  const mtlName = `${safeBase}.mtl`;
  const objName = `${safeBase}.obj`;

  const enc = new TextEncoder();
  const fileMap = {};
  const texKeyToFile = new Map();
  const matKeyToName = new Map();
  const objLines = ['# Exported by RDK.PG', `mtllib ${mtlName}`];
  const mtlLines = ['# Exported by RDK.PG'];

  let vOffset = 1;
  let vtOffset = 1;
  let vnOffset = 1;
  let matSeq = 0;
  let texSeq = 0;
  let hasAnyTexture = false;

  const meshes = [];
  object3D.traverse((node) => {
    if (node.isMesh && node.geometry?.attributes?.position) meshes.push(node);
  });

  if (!meshes.length) throw new Error('No mesh geometry to export');

  for (let mi = 0; mi < meshes.length; mi++) {
    const mesh = meshes[mi];
    const geo = mesh.geometry;
    const pos = geo.attributes.position;
    const uv = geo.attributes.uv;
    const norm = geo.attributes.normal;
    const idx = geo.index;
    const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;

    const texImage = mat?.map?.image || null;
    let texFile = null;
    if (texImage) {
      const texKey = mat.userData?.texKey || mat.map.uuid;
      if (texKeyToFile.has(texKey)) {
        texFile = texKeyToFile.get(texKey);
      } else {
        const pngBytes = await imageToPngUint8(texImage);
        if (pngBytes) {
          texFile = `tex_${texSeq++}.png`;
          texKeyToFile.set(texKey, texFile);
          fileMap[texFile] = pngBytes;
          hasAnyTexture = true;
        }
      }
    }

    const col = mat?.color;
    const opacity = typeof mat?.opacity === 'number' ? mat.opacity : 1;
    const matKey = `${texFile || 'none'}|${col ? col.getHexString() : 'ffffff'}|${opacity.toFixed(3)}`;
    let matName = matKeyToName.get(matKey);
    if (!matName) {
      matName = `mat_${matSeq++}`;
      matKeyToName.set(matKey, matName);
      mtlLines.push(`newmtl ${matName}`);
      mtlLines.push(`Kd ${col ? `${col.r.toFixed(4)} ${col.g.toFixed(4)} ${col.b.toFixed(4)}` : '1.0000 1.0000 1.0000'}`);
      mtlLines.push('Ka 0.2000 0.2000 0.2000');
      mtlLines.push('Ks 0.0000 0.0000 0.0000');
      mtlLines.push(`d ${opacity.toFixed(4)}`);
      if (texFile) mtlLines.push(`map_Kd ${texFile}`);
      mtlLines.push('');
    }

    objLines.push(`o ${sanitizePart(mesh.name, `part_${mi}`)}`);
    objLines.push(`usemtl ${matName}`);

    const m = mesh.matrixWorld.elements;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
      const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
      const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
      objLines.push(`v ${wx.toFixed(4)} ${wy.toFixed(4)} ${wz.toFixed(4)}`);
    }

    if (uv) {
      for (let i = 0; i < uv.count; i++) {
        objLines.push(`vt ${uv.getX(i).toFixed(5)} ${uv.getY(i).toFixed(5)}`);
      }
    }

    if (norm) {
      for (let i = 0; i < norm.count; i++) {
        const nx = norm.getX(i), ny = norm.getY(i), nz = norm.getZ(i);
        const wnx = m[0] * nx + m[4] * ny + m[8] * nz;
        const wny = m[1] * nx + m[5] * ny + m[9] * nz;
        const wnz = m[2] * nx + m[6] * ny + m[10] * nz;
        const len = Math.hypot(wnx, wny, wnz) || 1;
        objLines.push(`vn ${(wnx / len).toFixed(4)} ${(wny / len).toFixed(4)} ${(wnz / len).toFixed(4)}`);
      }
    }

    const fmtVert = (i) => {
      const vi = vOffset + i;
      const ti = uv ? `${vtOffset + i}` : '';
      const ni = norm ? `${vnOffset + i}` : '';
      if (!uv && !norm) return `${vi}`;
      if (uv && !norm) return `${vi}/${ti}`;
      if (!uv && norm) return `${vi}//${ni}`;
      return `${vi}/${ti}/${ni}`;
    };

    const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
    for (let t = 0; t < triCount; t++) {
      const a = idx ? idx.getX(t * 3) : t * 3;
      const b = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
      const c = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
      objLines.push(`f ${fmtVert(a)} ${fmtVert(b)} ${fmtVert(c)}`);
    }

    vOffset += pos.count;
    if (uv) vtOffset += uv.count;
    if (norm) vnOffset += norm.count;
  }

  if (!hasAnyTexture) {
    return exportObject3DToObj(object3D, objName);
  }

  fileMap[objName] = enc.encode(objLines.join('\n') + '\n');
  fileMap[mtlName] = enc.encode(mtlLines.join('\n') + '\n');

  const { zipSync } = await import(/* @vite-ignore */ 'https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js');
  const zipped = zipSync(fileMap, { level: 6 });
  const zipFilename = `${safeBase}_obj.zip`;
  triggerBlobDownload(new Blob([zipped], { type: 'application/zip' }), zipFilename);
  return { filename: zipFilename, embeddedTextures: true, textureCount: texSeq };
}

export function exportJsonFile(data, filename = 'export.json') {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  triggerBlobDownload(blob, filename);
  return true;
}

export function exportMarkdownFile(markdownText, filename = 'transcript.md') {
  const blob = new Blob([String(markdownText || '')], { type: 'text/markdown;charset=utf-8' });
  triggerBlobDownload(blob, filename);
  return true;
}

export function exportBytesFile(bytes, filename = 'asset.bin', mimeType = 'application/octet-stream') {
  const blob = new Blob([bytes], { type: mimeType });
  triggerBlobDownload(blob, filename);
  return true;
}

export async function exportPlotPackage({ snapshot = null, transcriptDb = null, markdown = '', baseName = 'plotbook' } = {}) {
  const safeBase = sanitizePart(baseName, 'plotbook');
  const enc = new TextEncoder();
  const fileMap = {};
  if (snapshot) fileMap[`${safeBase}.plotbook.json`] = enc.encode(`${JSON.stringify(snapshot, null, 2)}\n`);
  if (transcriptDb) fileMap[`${safeBase}.plottranscript.json`] = enc.encode(`${JSON.stringify(transcriptDb, null, 2)}\n`);
  if (markdown) fileMap[`${safeBase}.md`] = enc.encode(String(markdown));
  const zipName = `${safeBase}_plot_pack.zip`;
  await exportFilesToZip(fileMap, zipName);
  return { filename: zipName, count: Object.keys(fileMap).length };
}

export async function exportFilesToZip(fileMap, zipName = 'rdk-pg-export.zip') {
  const { zipSync } = await import(/* @vite-ignore */ 'https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js');
  const zipped = zipSync(fileMap, { level: 6 });
  triggerBlobDownload(new Blob([zipped], { type: 'application/zip' }), zipName);
  return true;
}

function pickWebmMimeType(hasAudio) {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = hasAudio
    ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  for (const m of candidates) {
    if (typeof MediaRecorder.isTypeSupported !== 'function' || MediaRecorder.isTypeSupported(m)) {
      return m;
    }
  }
  return '';
}

async function pickWebCodecsVideoConfig(width, height, fps) {
  if (typeof VideoEncoder === 'undefined' || typeof VideoEncoder.isConfigSupported !== 'function') return null;
  const bitrate = Math.max(800_000, Math.min(3_500_000, Math.round(width * height * fps * 0.85)));
  const candidates = [
    { codec: 'vp8', muxId: 'V_VP8', latencyMode: 'realtime' },
    { codec: 'vp8', muxId: 'V_VP8' },
    { codec: 'vp09.00.10.08', muxId: 'V_VP9', latencyMode: 'realtime' },
    { codec: 'vp09.00.10.08', muxId: 'V_VP9' },
  ];
  for (const c of candidates) {
    try {
      const cfg = {
        codec: c.codec,
        width,
        height,
        bitrate,
        framerate: fps,
      };
      if (c.latencyMode) cfg.latencyMode = c.latencyMode;
      const res = await VideoEncoder.isConfigSupported(cfg);
      if (res?.supported) return { ...cfg, muxId: c.muxId };
    } catch { /* try next codec */ }
  }
  return null;
}

async function encodeAudioBlobToOpus(audioBlob, muxer, checkAbort) {
  if (!audioBlob || typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') return null;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!AudioCtx || !OfflineCtx) return null;

  let decodeCtx = null;
  let audioEnc = null;
  try {
    decodeCtx = new AudioCtx();
    const rawBuf = await audioBlob.arrayBuffer();
    const decoded = await decodeCtx.decodeAudioData(rawBuf);
    const channels = Math.max(1, Math.min(2, decoded.numberOfChannels || 1));
    const targetRate = 48000;
    const targetFrames = Math.max(1, Math.ceil(decoded.duration * targetRate));

    const encCfg = { codec: 'opus', sampleRate: targetRate, numberOfChannels: channels, bitrate: channels === 1 ? 64000 : 96000 };
    const sup = await AudioEncoder.isConfigSupported?.(encCfg).catch(() => null);
    if (!sup?.supported) return null;

    // Resample to 48 kHz (required by Opus / WebM).
    const offCtx = new OfflineCtx(channels, targetFrames, targetRate);
    const src = offCtx.createBufferSource();
    src.buffer = decoded;
    src.connect(offCtx.destination);
    src.start(0);
    const resampled = await offCtx.startRendering();
    checkAbort();

    const chData = [];
    for (let c = 0; c < channels; c++) chData.push(resampled.getChannelData(c));

    let encErr = null;
    let opusDescription = null;
    audioEnc = new AudioEncoder({
      output: (chunk, meta) => {
        if (!opusDescription && meta?.decoderConfig?.description) {
          const d = meta.decoderConfig.description;
          opusDescription = d instanceof Uint8Array
            ? d.slice()
            : new Uint8Array(ArrayBuffer.isView(d) ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d.slice(0));
        }
        const pkt = new Uint8Array(chunk.byteLength);
        chunk.copyTo(pkt);
        muxer.addAudioPacket(pkt, chunk.timestamp, chunk.duration || 0);
      },
      error: (err) => { encErr = err; },
    });
    audioEnc.configure(encCfg);

    const frameChunk = 960; // 20 ms @ 48 kHz
    const total = resampled.length;
    for (let off = 0; off < total; off += frameChunk) {
      checkAbort();
      const count = Math.min(frameChunk, total - off);
      const planar = new Float32Array(count * channels);
      for (let c = 0; c < channels; c++) {
        planar.set(chData[c].subarray(off, off + count), c * count);
      }
      const ad = new AudioData({
        format: 'f32-planar',
        sampleRate: targetRate,
        numberOfFrames: count,
        numberOfChannels: channels,
        timestamp: Math.round((off * 1_000_000) / targetRate),
        data: planar,
      });
      audioEnc.encode(ad);
      ad.close();
      if (encErr) throw encErr;
    }
    await audioEnc.flush();
    if (encErr) throw encErr;
    return { channels, sampleRate: targetRate, codecPrivate: opusDescription };
  } catch {
    return null;
  } finally {
    try { audioEnc?.close(); } catch { /* ignore */ }
    if (decodeCtx) decodeCtx.close().catch(() => {});
  }
}

async function exportStrWithWebCodecs({
  safeFrames,
  safeFps,
  outW,
  outH,
  firstI420,
  firstCanvas,
  getFrameI420,
  getFrameCanvas,
  audioBlob,
  onProgress,
  checkAbort,
  filename,
}) {
  const vCfg = await pickWebCodecsVideoConfig(outW, outH, safeFps);
  if (!vCfg || typeof VideoFrame === 'undefined') return null;

  const canAudio = Boolean(audioBlob && typeof AudioEncoder !== 'undefined' && typeof AudioData !== 'undefined');
  let audioMeta = null;
  const muxer = new WebmMuxer({
    width: outW,
    height: outH,
    fps: safeFps,
    videoCodec: vCfg.muxId,
    audio: canAudio ? { channels: 2, sampleRate: 48000 } : null,
  });

  if (canAudio) {
    if (typeof onProgress === 'function') onProgress('audio', 0, safeFrames);
    audioMeta = await encodeAudioBlobToOpus(audioBlob, muxer, checkAbort);
    if (!audioMeta) {
      muxer.audio = null;
      muxer.packets = muxer.packets.filter((p) => p.track !== 2);
    } else {
      muxer.audio = audioMeta;
    }
  }

  let encErr = null;
  const videoEnc = new VideoEncoder({
    output: (chunk) => {
      const pkt = new Uint8Array(chunk.byteLength);
      chunk.copyTo(pkt);
      muxer.addVideoPacket(pkt, chunk.timestamp, chunk.duration || 0, chunk.type === 'key');
    },
    error: (err) => { encErr = err; },
  });
  const encConfigure = {
    codec: vCfg.codec,
    width: outW,
    height: outH,
    bitrate: vCfg.bitrate,
    framerate: safeFps,
  };
  if (vCfg.latencyMode) encConfigure.latencyMode = vCfg.latencyMode;
  videoEnc.configure(encConfigure);

  const frameUs = Math.round(1_000_000 / safeFps);
  const keyEvery = Math.max(15, Math.round(safeFps * 2)); // keyframe every ~2s for instant seeking
  let exportedCount = 0;
  let usedI420 = Boolean(firstI420);

  const waitQueue = async () => {
    if (videoEnc.encodeQueueSize > 8) {
      await new Promise((resolve) => {
        const waitDrain = () => {
          if (videoEnc.encodeQueueSize <= 4 || encErr) resolve();
          else setTimeout(waitDrain, 4);
        };
        waitDrain();
      });
    }
    if (encErr) throw encErr;
  };

  const encodeI420Frame = async (entry, idx) => {
    const vf = new VideoFrame(entry.i420, {
      format: 'I420',
      codedWidth: entry.width || outW,
      codedHeight: entry.height || outH,
      colorSpace: { matrix: 'smpte170m', fullRange: true },
      timestamp: Math.round((idx * 1_000_000) / safeFps),
      duration: frameUs,
    });
    videoEnc.encode(vf, { keyFrame: idx === 0 || (idx % keyEvery === 0) });
    vf.close();
    exportedCount++;
    await waitQueue();
  };

  const encodeCanvasFrame = async (cvs, idx) => {
    const vf = new VideoFrame(cvs, {
      timestamp: Math.round((idx * 1_000_000) / safeFps),
      duration: frameUs,
    });
    videoEnc.encode(vf, { keyFrame: idx === 0 || (idx % keyEvery === 0) });
    vf.close();
    exportedCount++;
    await waitQueue();
  };

  const fetchNext = (idx) => {
    if (idx >= safeFrames) return null;
    if (usedI420 && typeof getFrameI420 === 'function') {
      return Promise.resolve(getFrameI420(idx)).catch(() => null);
    }
    return Promise.resolve(getFrameCanvas(idx)).catch(() => null);
  };

  try {
    if (firstI420) await encodeI420Frame(firstI420, 0);
    else await encodeCanvasFrame(firstCanvas, 0);
    if (typeof onProgress === 'function') onProgress('encode', 1, safeFrames);

    let nextPromise = fetchNext(1);
    for (let i = 1; i < safeFrames; i++) {
      checkAbort();
      const frame = await nextPromise;
      nextPromise = fetchNext(i + 1);
      if (frame) {
        if (usedI420 && frame.i420) await encodeI420Frame(frame, i);
        else await encodeCanvasFrame(frame, i);
      }
      if (typeof onProgress === 'function') onProgress('encode', i + 1, safeFrames);
    }
    await videoEnc.flush();
    if (encErr) throw encErr;
  } finally {
    try { videoEnc.close(); } catch { /* ignore */ }
  }

  checkAbort();
  const exactDurMs = (safeFrames / safeFps) * 1000;
  const webmBytes = muxer.finalize(exactDurMs);
  const outBlob = new Blob([webmBytes], { type: 'video/webm' });
  const safeName = filename.toLowerCase().endsWith('.webm') ? filename : `${filename}.webm`;
  triggerBlobDownload(outBlob, safeName);
  return {
    filename: safeName,
    size: outBlob.size,
    frames: exportedCount,
    hasAudio: Boolean(audioMeta),
    mimeType: 'video/webm',
    durationMs: exactDurMs,
    fastPath: true,
    encoderLabel: usedI420 ? `WebCodecs ${vCfg.muxId === 'V_VP9' ? 'VP9' : 'VP8'} I420` : `WebCodecs ${vCfg.muxId === 'V_VP9' ? 'VP9' : 'VP8'}`,
  };
}

/**
 * Exports a decoded frame sequence (+ optional WAV audio Blob) as a seekable .webm container.
 * Prefers fast non-realtime WebCodecs I420 (VP8/VP9 + Opus) with SeekHead, CodecDelay,
 * SeekPreRoll, DefaultDuration, and dual-track Cues; falls back to Canvas/MediaRecorder + EBML patch.
 */
export async function exportStrToWebm({
  totalFrames,
  fps = 15,
  width = 320,
  height = 240,
  getFrameI420 = null,
  getFrameCanvas,
  audioBlob = null,
  filename = 'video.webm',
  onProgress = null,
  signal = null,
}) {
  const safeFrames = Math.max(1, totalFrames | 0);
  const safeFps = Math.max(1, Number(fps) || 15);
  const frameMs = 1000 / safeFps;
  const checkAbort = () => {
    if (signal?.aborted) throw new DOMException('Export cancelled.', 'AbortError');
  };

  // 1) Decode frame 0 first to lock exact output dimensions (prefer zero-RGBA I420 path).
  checkAbort();
  let firstI420 = null;
  let firstCanvas = null;
  if (typeof getFrameI420 === 'function') {
    try { firstI420 = await getFrameI420(0); } catch { firstI420 = null; }
  }
  if (!firstI420?.i420) {
    firstI420 = null;
    firstCanvas = await getFrameCanvas(0);
  }
  if (!firstI420 && !firstCanvas) throw new Error('No video frames available to export.');
  const outW = firstI420?.width || firstCanvas?.width || width;
  const outH = firstI420?.height || firstCanvas?.height || height;

  // 2) Fast path: WebCodecs non-realtime VP8/VP9 + Opus with SeekHead & Opus seek metadata.
  try {
    const fastRes = await exportStrWithWebCodecs({
      safeFrames,
      safeFps,
      outW,
      outH,
      firstI420,
      firstCanvas,
      getFrameI420,
      getFrameCanvas,
      audioBlob,
      onProgress,
      checkAbort,
      filename,
    });
    if (fastRes) return fastRes;
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    // Fall back to MediaRecorder below (need a canvas for captureStream).
    if (!firstCanvas) firstCanvas = await getFrameCanvas(0);
  }

  if (!firstCanvas) throw new Error('No video frames available to export.');

  if (typeof MediaRecorder === 'undefined') {
    throw new Error('MediaRecorder is not supported in this browser.');
  }

  const recCanvas = document.createElement('canvas');
  recCanvas.width = outW;
  recCanvas.height = outH;
  const ctx = recCanvas.getContext('2d');
  if (typeof recCanvas.captureStream !== 'function') {
    throw new Error('canvas.captureStream() is not supported in this browser.');
  }

  ctx.drawImage(firstCanvas, 0, 0, outW, outH);
  const stream = recCanvas.captureStream(safeFps);

  // Optional synchronized audio track via Web Audio MediaStreamDestination.
  let audioCtx = null;
  let audioSource = null;
  let hasAudio = false;
  if (audioBlob) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      try {
        audioCtx = new AudioCtx();
        if (audioCtx.state === 'suspended') await audioCtx.resume();
        const arrBuf = await audioBlob.arrayBuffer();
        const audioBuf = await audioCtx.decodeAudioData(arrBuf);
        const dest = audioCtx.createMediaStreamDestination();
        audioSource = audioCtx.createBufferSource();
        audioSource.buffer = audioBuf;
        audioSource.connect(dest);
        for (const track of dest.stream.getAudioTracks()) stream.addTrack(track);
        hasAudio = dest.stream.getAudioTracks().length > 0;
      } catch {
        if (audioCtx) {
          audioCtx.close().catch(() => {});
          audioCtx = null;
        }
        audioSource = null;
      }
    }
  }

  const mimeType = pickWebmMimeType(hasAudio);
  const recOpts = mimeType ? { mimeType, videoBitsPerSecond: 2_500_000 } : { videoBitsPerSecond: 2_500_000 };
  const recorder = new MediaRecorder(stream, recOpts);

  const chunks = [];
  recorder.addEventListener('dataavailable', (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  });

  const finished = new Promise((resolve, reject) => {
    recorder.addEventListener('stop', () => resolve());
    recorder.addEventListener('error', (ev) => reject(ev?.error || new Error('MediaRecorder error')));
  });

  recorder.start(250);
  if (audioSource) audioSource.start(0);

  let exportedCount = 1;
  if (typeof onProgress === 'function') onProgress('encode', 1, safeFrames);

  let nextPromise = safeFrames > 1 ? Promise.resolve(getFrameCanvas(1)).catch(() => null) : null;
  const t0 = performance.now();
  try {
    for (let i = 1; i < safeFrames; i++) {
      checkAbort();
      const cvs = await nextPromise;
      nextPromise = (i + 1 < safeFrames) ? Promise.resolve(getFrameCanvas(i + 1)).catch(() => null) : null;
      if (cvs) {
        ctx.drawImage(cvs, 0, 0, outW, outH);
        exportedCount++;
      }
      if (typeof onProgress === 'function') onProgress('encode', i + 1, safeFrames);
      const targetMs = t0 + i * frameMs;
      const wait = targetMs - performance.now();
      if (wait > 4) {
        await new Promise((r) => setTimeout(r, wait));
      }
    }
    // Hold the final frame long enough for MediaRecorder to flush it completely (never cut off the end).
    await new Promise((r) => setTimeout(r, Math.max(220, frameMs * 2.5)));
  } finally {
    try { recorder.stop(); } catch { /* ignore */ }
    await finished.catch(() => {});
    try { audioSource?.stop(); } catch { /* ignore */ }
    if (audioCtx) audioCtx.close().catch(() => {});
    for (const track of stream.getTracks()) track.stop();
  }

  checkAbort();
  const rawBlob = new Blob(chunks, { type: mimeType || 'video/webm' });
  const exactDurMs = (safeFrames / safeFps) * 1000;
  let outBlob = rawBlob;
  try {
    const rawBytes = new Uint8Array(await rawBlob.arrayBuffer());
    const patched = patchWebmSeekable(rawBytes, exactDurMs);
    outBlob = new Blob([patched], { type: mimeType || 'video/webm' });
  } catch { /* fall back to unpatched blob */ }

  const safeName = filename.toLowerCase().endsWith('.webm') ? filename : `${filename}.webm`;
  triggerBlobDownload(outBlob, safeName);
  return {
    filename: safeName,
    size: outBlob.size,
    frames: exportedCount,
    hasAudio,
    mimeType: mimeType || 'video/webm',
    durationMs: exactDurMs,
    fastPath: false,
    encoderLabel: 'MediaRecorder fallback',
  };
}

/**
 * Fast zero-IDCT export: transcodes PS1 MDEC BS frames directly to Baseline JPEG in DCT domain
 * and muxes them with optional raw PCM S16LE WAV audio into a fully seekable RIFF AVI ('idx1').
 */
export async function exportStrToAviMjpeg({
  totalFrames,
  fps = 15,
  width = 320,
  height = 240,
  getFrameJpeg,
  audioBlob = null,
  filename = 'video.avi',
  onProgress = null,
  signal = null,
}) {
  const safeFrames = Math.max(1, totalFrames | 0);
  const safeFps = Math.max(1, Number(fps) || 15);
  const checkAbort = () => {
    if (signal?.aborted) throw new DOMException('Export cancelled.', 'AbortError');
  };

  let audio = null;
  if (audioBlob) {
    try {
      const wavBuf = new Uint8Array(await audioBlob.arrayBuffer());
      audio = parseWavPcm16(wavBuf);
    } catch { audio = null; }
  }

  checkAbort();
  const first = await getFrameJpeg(0);
  if (!first?.jpeg?.byteLength) throw new Error('Zero-IDCT MJPEG transcoding is unavailable for this video.');
  const outW = first.width || width;
  const outH = first.height || height;
  const muxer = new AviMjpegMuxer({ width: outW, height: outH, fps: safeFps, audio });
  muxer.addJpegFrame(first.jpeg);
  let exportedCount = 1;
  if (typeof onProgress === 'function') onProgress('mjpeg', 1, safeFrames);

  let nextPromise = safeFrames > 1 ? Promise.resolve(getFrameJpeg(1)).catch(() => null) : null;
  for (let i = 1; i < safeFrames; i++) {
    checkAbort();
    const res = await nextPromise;
    nextPromise = (i + 1 < safeFrames) ? Promise.resolve(getFrameJpeg(i + 1)).catch(() => null) : null;
    if (res?.jpeg?.byteLength) {
      muxer.addJpegFrame(res.jpeg);
      exportedCount++;
    }
    if (typeof onProgress === 'function') onProgress('mjpeg', i + 1, safeFrames);
  }

  checkAbort();
  const aviBytes = muxer.finalize();
  const outBlob = new Blob([aviBytes], { type: 'video/x-msvideo' });
  const safeName = filename.toLowerCase().endsWith('.avi') ? filename : `${filename}.avi`;
  triggerBlobDownload(outBlob, safeName);
  return {
    filename: safeName,
    size: outBlob.size,
    frames: exportedCount,
    hasAudio: Boolean(audio),
    mimeType: 'video/x-msvideo',
    durationMs: (exportedCount / safeFps) * 1000,
    fastPath: true,
    encoderLabel: 'AVI MJPEG (zero-IDCT)',
  };
}

/**
 * Exports all video frames as numbered PNG files inside a single .zip bundle.
 */
export async function exportFramesToZip({
  totalFrames,
  getFrameCanvas,
  baseName = 'video',
  onProgress = null,
  signal = null,
}) {
  const safeBase = sanitizePart(String(baseName || 'video').replace(/\.[^.]+$/, ''), 'video');
  const fileMap = {};
  const pad = Math.max(3, String(totalFrames).length);
  let nextPromise = totalFrames > 0 ? Promise.resolve(getFrameCanvas(0)).catch(() => null) : null;
  for (let i = 0; i < totalFrames; i++) {
    if (signal?.aborted) throw new DOMException('Export cancelled.', 'AbortError');
    const cvs = await nextPromise;
    nextPromise = (i + 1 < totalFrames) ? Promise.resolve(getFrameCanvas(i + 1)).catch(() => null) : null;
    if (!cvs) continue;
    const png = await imageToPngUint8(cvs);
    if (png) fileMap[`${safeBase}_${String(i).padStart(pad, '0')}.png`] = png;
    if (typeof onProgress === 'function') onProgress(i + 1, totalFrames);
  }
  if (signal?.aborted) throw new DOMException('Export cancelled.', 'AbortError');
  const count = Object.keys(fileMap).length;
  if (!count) throw new Error('No video frames available to export.');
  const zipName = `${safeBase}_frames.zip`;
  await exportFilesToZip(fileMap, zipName);
  return { filename: zipName, count };
}

/**
 * Batch-exports .BS UI screens as PNG files inside a single .zip bundle.
 */
export async function exportBsScreensToZip(screens, decodeFn, zipName = 'ui_screens.zip', onProgress = null, { signal = null } = {}) {
  if (!Array.isArray(screens) || !screens.length) throw new Error('No .BS screens to export.');
  const fileMap = {};
  for (let i = 0; i < screens.length; i++) {
    if (signal?.aborted) throw new DOMException('Export cancelled.', 'AbortError');
    const s = screens[i];
    const res = await decodeFn(s, i);
    if (res?.canvas) {
      const png = await imageToPngUint8(res.canvas);
      if (png) {
        const stem = sanitizePart((s.name || `screen_${i}`).replace(/\.BS$/i, ''), `screen_${i}`);
        fileMap[`${stem}.png`] = png;
      }
    }
    if (typeof onProgress === 'function') onProgress(i + 1, screens.length);
  }
  if (signal?.aborted) throw new DOMException('Export cancelled.', 'AbortError');
  const count = Object.keys(fileMap).length;
  if (!count) throw new Error('No decoded .BS screens available to export.');
  await exportFilesToZip(fileMap, zipName);
  return { filename: zipName, count };
}

/**
 * Exports parsed controller demo_input frames as structured JSON.
 */
export function exportDemoInputToJson(demo, formatButtons = null, filename = 'demo_input.json') {
  const frames = Array.isArray(demo?.frames) ? demo.frames : [];
  const enriched = frames.map((f, i) => {
    const mask = Number(f?.buttons) || 0;
    return {
      index: f?.index ?? i,
      buttons: mask,
      buttonsHex: `0x${mask.toString(16).toUpperCase().padStart(4, '0')}`,
      labels: typeof formatButtons === 'function' ? formatButtons(mask) : [],
      lx: f?.lx ?? 128,
      ly: f?.ly ?? 128,
      rx: f?.rx ?? 128,
      ry: f?.ry ?? 128,
    };
  });
  const payload = {
    path: demo?.path || null,
    name: demo?.name || null,
    frameBytes: demo?.frameBytes ?? 6,
    frameCount: enriched.length,
    trailingBytes: demo?.trailingBytes ?? 0,
    activeFrames: enriched.filter((f) => f.buttons !== 0).length,
    frames: enriched,
  };
  return exportJsonFile(payload, filename);
}

/**
 * Exports parsed controller demo_input frames as a human-readable .txt command log.
 */
export function exportDemoInputToTxt(demo, formatButtons = null, filename = 'demo_input.txt') {
  const frames = Array.isArray(demo?.frames) ? demo.frames : [];
  const name = demo?.name || demo?.path || 'DEMO';
  const lines = [
    `# ${name} — ${frames.length} frames (${demo?.frameBytes ?? 6} B/frame)`,
    '# frame  | mask   | buttons                  | L(x,y)       | R(x,y)',
  ];
  const pad = Math.max(4, String(frames.length).length);
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i] || {};
    const mask = Number(f.buttons) || 0;
    const hex = `0x${mask.toString(16).toUpperCase().padStart(4, '0')}`;
    const labels = typeof formatButtons === 'function' ? formatButtons(mask) : [];
    const btnStr = (labels.length ? labels.join('+') : 'IDLE').padEnd(24, ' ');
    const lStr = `L(${String(f.lx ?? 128).padStart(3, ' ')},${String(f.ly ?? 128).padStart(3, ' ')})`;
    const rStr = `R(${String(f.rx ?? 128).padStart(3, ' ')},${String(f.ry ?? 128).padStart(3, ' ')})`;
    lines.push(`f=${String(f.index ?? i).padStart(pad, '0')} | ${hex} | ${btnStr} | ${lStr} | ${rStr}`);
  }
  const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
  triggerBlobDownload(blob, filename);
  return true;
}
