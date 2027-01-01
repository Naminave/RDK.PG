/**
 * Minimal zero-dependency pure-JS RIFF AVI 1.0 muxer for zero-IDCT PS1 .STR export.
 * Writes standard Motion-JPEG ('MJPG') video + optional raw PCM S16LE audio + 'idx1' seek index.
 * Browser + Node safe; playable directly in VLC, mpv, Kodi, ffmpeg, Blender, and most desktop/Android players.
 */

const textEncoder = new TextEncoder();

function writeFourCC(dv, off, cc) {
  for (let i = 0; i < 4; i++) dv.setUint8(off + i, cc.charCodeAt(i) & 0xFF);
}

function makeChunk(fourCC, payload) {
  const data = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const pad = data.byteLength & 1;
  const out = new Uint8Array(8 + data.byteLength + pad);
  const dv = new DataView(out.buffer);
  writeFourCC(dv, 0, fourCC);
  dv.setUint32(4, data.byteLength, true);
  out.set(data, 8);
  return out;
}

function makeList(listType, children) {
  let bodyLen = 4;
  for (let i = 0; i < children.length; i++) bodyLen += children[i].byteLength;
  const out = new Uint8Array(8 + bodyLen);
  const dv = new DataView(out.buffer);
  writeFourCC(dv, 0, 'LIST');
  dv.setUint32(4, bodyLen, true);
  writeFourCC(dv, 8, listType);
  let off = 12;
  for (let i = 0; i < children.length; i++) {
    out.set(children[i], off);
    off += children[i].byteLength;
  }
  return out;
}

function buildAvih({ width, height, fps, frameCount, streamCount, maxBytesPerSec, suggestedBufSize }) {
  const buf = new Uint8Array(56);
  const dv = new DataView(buf.buffer);
  const usPerFrame = Math.max(1, Math.round(1_000_000 / Math.max(1, fps)));
  dv.setUint32(0, usPerFrame, true);
  dv.setUint32(4, Math.max(1, maxBytesPerSec | 0), true);
  dv.setUint32(8, 0, true); // padding granularity
  // AVIF_HASINDEX (0x10) | AVIF_ISINTERLEAVED (0x100) | AVIF_TRUSTCKTYPE (0x800)
  dv.setUint32(12, 0x00000910, true);
  dv.setUint32(16, frameCount >>> 0, true);
  dv.setUint32(20, 0, true); // initial frames
  dv.setUint32(24, streamCount >>> 0, true);
  dv.setUint32(28, suggestedBufSize >>> 0, true);
  dv.setUint32(32, width >>> 0, true);
  dv.setUint32(36, height >>> 0, true);
  return makeChunk('avih', buf);
}

function buildVideoStrl({ width, height, fpsRate, fpsScale, frameCount, maxJpegBytes }) {
  const strh = new Uint8Array(56);
  const sh = new DataView(strh.buffer);
  writeFourCC(sh, 0, 'vids');
  writeFourCC(sh, 4, 'MJPG');
  sh.setUint32(8, 0, true); // flags
  sh.setUint16(12, 0, true); // priority
  sh.setUint16(14, 0, true); // language
  sh.setUint32(16, 0, true); // initial frames
  sh.setUint32(20, fpsScale >>> 0, true);
  sh.setUint32(24, fpsRate >>> 0, true);
  sh.setUint32(28, 0, true); // start
  sh.setUint32(32, frameCount >>> 0, true);
  sh.setUint32(36, Math.max(4096, maxJpegBytes) >>> 0, true);
  sh.setInt32(40, -1, true); // quality (default)
  sh.setUint32(44, 0, true); // sample size (variable)
  sh.setInt16(48, 0, true); // left
  sh.setInt16(50, 0, true); // top
  sh.setInt16(52, width, true); // right
  sh.setInt16(54, height, true); // bottom

  const strf = new Uint8Array(40);
  const sf = new DataView(strf.buffer);
  sf.setUint32(0, 40, true); // biSize
  sf.setInt32(4, width, true);
  sf.setInt32(8, height, true);
  sf.setUint16(12, 1, true); // biPlanes
  sf.setUint16(14, 24, true); // biBitCount
  writeFourCC(sf, 16, 'MJPG');
  sf.setUint32(20, (width * height * 3) >>> 0, true);

  return makeList('strl', [makeChunk('strh', strh), makeChunk('strf', strf)]);
}

function buildAudioStrl({ sampleRate, channels, totalFrames }) {
  const blockAlign = channels * 2;
  const byteRate = sampleRate * blockAlign;

  const strh = new Uint8Array(56);
  const sh = new DataView(strh.buffer);
  writeFourCC(sh, 0, 'auds');
  sh.setUint32(4, 0, true); // fccHandler
  sh.setUint32(8, 0, true); // flags
  sh.setUint16(12, 0, true); // priority
  sh.setUint16(14, 0, true); // language
  sh.setUint32(16, 0, true); // initial frames
  sh.setUint32(20, blockAlign >>> 0, true);
  sh.setUint32(24, byteRate >>> 0, true);
  sh.setUint32(28, 0, true); // start
  sh.setUint32(32, totalFrames >>> 0, true);
  sh.setUint32(36, Math.max(blockAlign, Math.round(byteRate / 10)) >>> 0, true);
  sh.setInt32(40, -1, true);
  sh.setUint32(44, blockAlign >>> 0, true);

  const strf = new Uint8Array(18);
  const sf = new DataView(strf.buffer);
  sf.setUint16(0, 1, true); // WAVE_FORMAT_PCM
  sf.setUint16(2, channels, true);
  sf.setUint32(4, sampleRate >>> 0, true);
  sf.setUint32(8, byteRate >>> 0, true);
  sf.setUint16(12, blockAlign, true);
  sf.setUint16(14, 16, true); // bits per sample
  sf.setUint16(16, 0, true); // cbSize

  return makeList('strl', [makeChunk('strh', strh), makeChunk('strf', strf)]);
}

function writeChunkInto(out, dv, off, fourCC, payload) {
  const data = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  writeFourCC(dv, off, fourCC);
  dv.setUint32(off + 4, data.byteLength, true);
  out.set(data, off + 8);
  return off + 8 + data.byteLength + (data.byteLength & 1);
}

/**
 * Pure-JS RIFF AVI muxer for MJPEG frames + optional PCM S16LE audio.
 */
export class AviMjpegMuxer {
  constructor({ width, height, fps = 15, audio = null }) {
    this.width = width | 0;
    this.height = height | 0;
    this.fps = Math.max(1, Number(fps) || 15);
    this.audio = audio && audio.pcm?.byteLength
      ? {
          channels: audio.channels === 1 ? 1 : 2,
          sampleRate: Math.max(8000, audio.sampleRate | 0 || 37800),
          pcmBytes: audio.pcm instanceof Uint8Array
            ? audio.pcm
            : new Uint8Array(audio.pcm.buffer, audio.pcm.byteOffset, audio.pcm.byteLength),
        }
      : null;
    this.frames = [];
    this.maxJpegBytes = 0;
    this.totalJpegBytes = 0;
  }

  addJpegFrame(jpegBytes) {
    if (!jpegBytes?.byteLength) return;
    const u8 = jpegBytes instanceof Uint8Array ? jpegBytes : new Uint8Array(jpegBytes);
    this.frames.push(u8);
    if (u8.byteLength > this.maxJpegBytes) this.maxJpegBytes = u8.byteLength;
    this.totalJpegBytes += u8.byteLength;
  }

  finalize() {
    const frameCount = this.frames.length;
    const fpsScale = 1000;
    const fpsRate = Math.round(this.fps * fpsScale);
    const hasAudio = Boolean(this.audio && this.audio.pcmBytes.byteLength > 0);
    const streamCount = hasAudio ? 2 : 1;

    // Pre-compute chunk plan & exact byte sizes so we allocate ONE output Uint8Array (~75% less peak RAM).
    const moviPlan = []; // { cc, data, pad }
    const idxRecords = []; // { cc, size, offset }
    let moviBodyBytes = 4; // 'movi' FourCC

    let pcmOff = 0;
    const blockAlign = hasAudio ? this.audio.channels * 2 : 0;
    const totalPcmFrames = hasAudio ? Math.floor(this.audio.pcmBytes.byteLength / blockAlign) : 0;
    const totalPcmBytesAligned = totalPcmFrames * blockAlign;
    const pcmPerFrame = hasAudio ? (this.audio.sampleRate / this.fps) : 0;

    for (let i = 0; i < frameCount; i++) {
      const f = this.frames[i];
      const fPad = f.byteLength & 1;
      idxRecords.push({ cc: '00dc', size: f.byteLength, offset: moviBodyBytes });
      moviPlan.push({ cc: '00dc', data: f });
      moviBodyBytes += 8 + f.byteLength + fPad;

      if (hasAudio && pcmOff < totalPcmBytesAligned) {
        const targetSample = (i === frameCount - 1)
          ? totalPcmFrames
          : Math.min(totalPcmFrames, Math.round((i + 1) * pcmPerFrame));
        const endByte = Math.min(totalPcmBytesAligned, targetSample * blockAlign);
        if (endByte > pcmOff) {
          const slice = this.audio.pcmBytes.subarray(pcmOff, endByte);
          const aPad = slice.byteLength & 1;
          idxRecords.push({ cc: '01wb', size: slice.byteLength, offset: moviBodyBytes });
          moviPlan.push({ cc: '01wb', data: slice });
          moviBodyBytes += 8 + slice.byteLength + aPad;
          pcmOff = endByte;
        }
      }
    }

    // Flush any remaining trailing audio so the soundtrack is never truncated.
    if (hasAudio && pcmOff < totalPcmBytesAligned) {
      const slice = this.audio.pcmBytes.subarray(pcmOff, totalPcmBytesAligned);
      const aPad = slice.byteLength & 1;
      idxRecords.push({ cc: '01wb', size: slice.byteLength, offset: moviBodyBytes });
      moviPlan.push({ cc: '01wb', data: slice });
      moviBodyBytes += 8 + slice.byteLength + aPad;
    }

    const durS = Math.max(0.001, frameCount / this.fps);
    const maxBytesPerSec = Math.round((this.totalJpegBytes + (hasAudio ? totalPcmBytesAligned : 0)) / durS);

    const hdrlChildren = [
      buildAvih({
        width: this.width,
        height: this.height,
        fps: this.fps,
        frameCount,
        streamCount,
        maxBytesPerSec,
        suggestedBufSize: Math.max(4096, this.maxJpegBytes),
      }),
      buildVideoStrl({
        width: this.width,
        height: this.height,
        fpsRate,
        fpsScale,
        frameCount,
        maxJpegBytes: this.maxJpegBytes,
      }),
    ];
    if (hasAudio) {
      hdrlChildren.push(buildAudioStrl({
        sampleRate: this.audio.sampleRate,
        channels: this.audio.channels,
        totalFrames: totalPcmFrames,
      }));
    }

    const hdrl = makeList('hdrl', hdrlChildren);
    const idxBodyBytes = idxRecords.length * 16;
    const moviListBytes = 8 + moviBodyBytes;
    const idx1ChunkBytes = 8 + idxBodyBytes;
    const totalBodyBytes = hdrl.byteLength + moviListBytes + idx1ChunkBytes;

    // Single contiguous allocation for RIFF AVI output.
    const riff = new Uint8Array(12 + totalBodyBytes);
    const rv = new DataView(riff.buffer);
    writeFourCC(rv, 0, 'RIFF');
    rv.setUint32(4, 4 + totalBodyBytes, true);
    writeFourCC(rv, 8, 'AVI ');

    let pos = 12;
    riff.set(hdrl, pos);
    pos += hdrl.byteLength;

    writeFourCC(rv, pos, 'LIST');
    rv.setUint32(pos + 4, moviBodyBytes, true);
    writeFourCC(rv, pos + 8, 'movi');
    pos += 12;

    for (let i = 0; i < moviPlan.length; i++) {
      const item = moviPlan[i];
      pos = writeChunkInto(riff, rv, pos, item.cc, item.data);
    }

    writeFourCC(rv, pos, 'idx1');
    rv.setUint32(pos + 4, idxBodyBytes, true);
    pos += 8;
    for (let i = 0; i < idxRecords.length; i++) {
      const r = idxRecords[i];
      writeFourCC(rv, pos, r.cc);
      rv.setUint32(pos + 4, 0x10, true); // AVIIF_KEYFRAME
      rv.setUint32(pos + 8, r.offset >>> 0, true);
      rv.setUint32(pos + 12, r.size >>> 0, true);
      pos += 16;
    }

    return riff;
  }
}

/**
 * Parse a standard RIFF/WAVE PCM16 buffer into { channels, sampleRate, pcm }.
 */
export function parseWavPcm16(wavBytes) {
  const bytes = wavBytes instanceof Uint8Array ? wavBytes : new Uint8Array(wavBytes || 0);
  if (bytes.byteLength < 44) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;

  let pos = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataSlice = null;

  while (pos + 8 <= bytes.byteLength) {
    const id = tag(pos);
    const size = dv.getUint32(pos + 4, true);
    const bodyStart = pos + 8;
    const bodyEnd = Math.min(bytes.byteLength, bodyStart + size);
    if (id === 'fmt ' && size >= 16) {
      audioFormat = dv.getUint16(bodyStart, true);
      channels = dv.getUint16(bodyStart + 2, true);
      sampleRate = dv.getUint32(bodyStart + 4, true);
      bitsPerSample = dv.getUint16(bodyStart + 14, true);
    } else if (id === 'data') {
      dataSlice = bytes.subarray(bodyStart, bodyEnd);
    }
    pos = bodyStart + size + (size & 1);
  }
  if (audioFormat !== 1 || bitsPerSample !== 16 || !dataSlice?.byteLength || !channels || !sampleRate) {
    return null;
  }
  return { channels, sampleRate, pcm: dataSlice };
}

export { textEncoder as _aviTextEncoder };
