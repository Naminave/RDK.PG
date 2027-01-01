/**
 * RDK.PG Universal Background Media Worker (zero static imports into RDK.PG.Modules).
 * Platform-specific codecs (e.g. PS1 MDEC BS v2/v3, CD-XA ADPCM) are loaded dynamically
 * via `payload.codecModuleUrl` declared by the mounted session/manifest.
 *
 * Universal inline tasks:
 *   - 'pcmToWav'      : Converts Int16/Float32 PCM to a RIFF/WAVE ArrayBuffer.
 *   - 'parseDemo'     : Parses fixed-stride controller demo_input recordings.
 *   - 'analyzeImage'  : Counts unique colors & transparency stats on ImageData.
 *   - 'audioPeaks'    : Computes waveform bar peaks for fast audio scrubbing UI.
 *   - 'fnv1a'         : Computes fast FNV-1a checksum hex for any binary buffer.
 *
 * Dynamically bridged codec tasks (require `payload.codecModuleUrl`):
 *   - 'decodeMdecBs'         : Decodes MDEC BS v2/v3 to transferable RGBA.
 *   - 'decodeXaSectors'      : Decodes raw CD-XA ADPCM sectors to transferable Int16 PCM.
 *   - 'decodeXaSectorsToWav' : Decodes raw CD-XA ADPCM sectors to WAV + optional peaks.
 */

const codecModuleCache = new Map();

async function loadCodecModule(codecModuleUrl) {
  if (typeof codecModuleUrl !== 'string' || !codecModuleUrl.trim()) {
    throw new Error('Missing codecModuleUrl for worker codec task.');
  }
  const url = codecModuleUrl.trim();
  if (!codecModuleCache.has(url)) {
    codecModuleCache.set(url, import(url));
  }
  return codecModuleCache.get(url);
}

// ---------------------------------------------------------------------------
// Universal zero-dependency helpers (PCM / WAV / Demo / Image / Peaks / Hash)
// ---------------------------------------------------------------------------

function encodeWavFromPcm(pcm, channels = 1, sampleRate = 11025) {
  const numSamples = pcm.length;
  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const dataSize = numSamples * bytesPerSample;
  const buf = new ArrayBuffer(44 + dataSize);
  const dv = new DataView(buf);

  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  dv.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, channels, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * blockAlign, true);
  dv.setUint16(32, blockAlign, true);
  dv.setUint16(34, 16, true);
  writeStr(36, 'data');
  dv.setUint32(40, dataSize, true);

  let offset = 44;
  if (pcm instanceof Float32Array) {
    for (let i = 0; i < numSamples; i++) {
      const s = Math.max(-1, Math.min(1, pcm[i]));
      dv.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
      offset += 2;
    }
  } else {
    for (let i = 0; i < numSamples; i++) {
      const s = Math.max(-32768, Math.min(32767, pcm[i] | 0));
      dv.setInt16(offset, s, true);
      offset += 2;
    }
  }
  return buf;
}

function parseDemoBuffer(buffer, frameBytes = 6) {
  const bytes = new Uint8Array(buffer);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const stride = Math.max(2, frameBytes | 0);
  const count = Math.floor(bytes.length / stride);
  const frames = new Array(count);
  for (let i = 0; i < count; i++) {
    const o = i * stride;
    frames[i] = {
      index: i,
      buttons: dv.getUint16(o, true),
      rx: stride > 2 ? bytes[o + 2] : 128,
      ry: stride > 3 ? bytes[o + 3] : 128,
      lx: stride > 4 ? bytes[o + 4] : 128,
      ly: stride > 5 ? bytes[o + 5] : 128,
    };
  }
  return frames;
}

function analyzeImageBuffer(buffer, width, height) {
  const data = new Uint8ClampedArray(buffer);
  const colors = new Set();
  let transparentPixels = 0;
  const total = Math.max(1, width * height);
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const a = data[i + 3];
    if (a < 255) transparentPixels++;
    if (colors.size <= 4096) {
      colors.add(((r << 24) | (g << 16) | (b << 8) | a) >>> 0);
    }
  }
  return {
    width,
    height,
    uniqueColors: colors.size > 4096 ? '4096+' : colors.size,
    transparentRatio: Number((transparentPixels / total).toFixed(3)),
  };
}

function fnv1aHex(buffer) {
  const bytes = new Uint8Array(buffer);
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0').toUpperCase();
}

function computeAudioPeaks(buffer, channels = 1, bins = 96) {
  const pcm = new Int16Array(buffer);
  const totalFrames = Math.max(1, Math.floor(pcm.length / Math.max(1, channels)));
  const binCount = Math.max(8, Math.min(bins, totalFrames));
  const step = totalFrames / binCount;
  const peaks = new Float32Array(binCount);
  for (let b = 0; b < binCount; b++) {
    const start = Math.floor(b * step) * channels;
    const end = Math.min(pcm.length, Math.floor((b + 1) * step) * channels);
    let maxAbs = 0;
    for (let i = start; i < end; i++) {
      const a = Math.abs(pcm[i]) / 32768;
      if (a > maxAbs) maxAbs = a;
    }
    peaks[b] = maxAbs;
  }
  return peaks;
}

self.addEventListener('message', async (event) => {
  const { id, task, payload } = event.data || {};
  try {
    switch (task) {
      case 'ping': {
        self.postMessage({ id, ok: true, result: 'pong' });
        break;
      }
      case 'decodeMdecBs': {
        const codecs = await loadCodecModule(payload.codecModuleUrl);
        const res = codecs.decodeMdecBs(payload.buffer, payload);
        if (!res) {
          self.postMessage({ id, ok: true, result: null });
        } else {
          self.postMessage({ id, ok: true, result: res }, [res.rgbaBuffer]);
        }
        break;
      }
      case 'decodeMdecBsI420': {
        const codecs = await loadCodecModule(payload.codecModuleUrl);
        if (typeof codecs.decodeMdecBsI420 !== 'function') {
          self.postMessage({ id, ok: true, result: null });
          break;
        }
        const res = codecs.decodeMdecBsI420(payload.buffer, payload);
        if (!res) {
          self.postMessage({ id, ok: true, result: null });
        } else {
          self.postMessage({ id, ok: true, result: res }, [res.i420Buffer]);
        }
        break;
      }
      case 'transcodeMdecBsJpeg': {
        const codecs = await loadCodecModule(payload.codecModuleUrl);
        if (typeof codecs.transcodeMdecBsJpeg !== 'function') {
          self.postMessage({ id, ok: true, result: null });
          break;
        }
        const res = codecs.transcodeMdecBsJpeg(payload.buffer, payload);
        if (!res) {
          self.postMessage({ id, ok: true, result: null });
        } else {
          self.postMessage({ id, ok: true, result: res }, [res.jpegBuffer]);
        }
        break;
      }
      case 'decodeXaSectors': {
        const codecs = await loadCodecModule(payload.codecModuleUrl);
        const res = codecs.decodeXaSectors(payload.buffer, payload);
        self.postMessage(
          { id, ok: true, result: { pcmBuffer: res.pcm.buffer, frames: res.frames, state: res.state } },
          [res.pcm.buffer]
        );
        break;
      }
      case 'decodeXaSectorsToWav': {
        const codecs = await loadCodecModule(payload.codecModuleUrl);
        const channels = payload.channels === 1 ? 1 : 2;
        const sampleRate = payload.sampleRate || 37800;
        const res = codecs.decodeXaSectors(payload.buffer, payload);
        if (!res.frames) {
          self.postMessage({ id, ok: true, result: null });
          break;
        }
        const wavEncoder = typeof codecs.encodeWavFromPcm === 'function' ? codecs.encodeWavFromPcm : encodeWavFromPcm;
        const wavBuffer = wavEncoder(res.pcm, channels, sampleRate);
        const peaks = payload.withPeaks ? computeAudioPeaks(res.pcm.buffer, channels, payload.bins || 96) : null;
        const transfers = [wavBuffer];
        if (peaks) transfers.push(peaks.buffer);
        self.postMessage(
          {
            id,
            ok: true,
            result: {
              wavBuffer,
              peaksBuffer: peaks ? peaks.buffer : null,
              channels,
              sampleRate,
              frames: res.frames,
            },
          },
          transfers
        );
        break;
      }
      case 'pcmToWav': {
        const wavBuf = encodeWavFromPcm(payload.pcm, payload.channels, payload.sampleRate);
        self.postMessage({ id, ok: true, result: wavBuf }, [wavBuf]);
        break;
      }
      case 'parseDemo': {
        const frames = parseDemoBuffer(payload.buffer, payload.frameBytes);
        self.postMessage({ id, ok: true, result: frames });
        break;
      }
      case 'analyzeImage': {
        const stats = analyzeImageBuffer(payload.buffer, payload.width, payload.height);
        self.postMessage({ id, ok: true, result: stats });
        break;
      }
      case 'audioPeaks': {
        const peaks = computeAudioPeaks(payload.buffer, payload.channels, payload.bins);
        self.postMessage({ id, ok: true, result: peaks.buffer }, [peaks.buffer]);
        break;
      }
      case 'fnv1a': {
        const hex = fnv1aHex(payload.buffer);
        self.postMessage({ id, ok: true, result: hex });
        break;
      }
      default:
        self.postMessage({ id, ok: false, error: `Unknown worker task: ${task}` });
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
});
