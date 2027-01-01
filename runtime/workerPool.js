/**
 * Lightweight Web Worker pool using standard postMessage + Transferable ArrayBuffers.
 * - GitHub Pages safe (no SharedArrayBuffer / COOP / COEP needed).
 * - Gracefully degrades to inline execution when Workers are unavailable.
 */

export class MediaWorkerPool {
  constructor(workerUrl = './core/workers/mediaWorker.js', { taskTimeoutMs = 8000, handshakeTimeoutMs = 1000 } = {}) {
    this.workerUrl = workerUrl;
    this.taskTimeoutMs = taskTimeoutMs;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.codecModuleUrl = null;
    this.worker = null;
    this.handshakePromise = null;
    this.ready = false;
    this.supported = typeof Worker !== 'undefined';
    this.nextId = 1;
    this.pending = new Map();
    this.failed = false;
    this.consecutiveTimeouts = 0;
    this.lastError = null;
  }

  _restartWorker(err) {
    const message = err?.message || 'Worker task timed out';
    this.consecutiveTimeouts += 1;
    if (this.consecutiveTimeouts >= 3) {
      this._failWorker(err);
      return;
    }
    this.lastError = message;
    console.warn(`[MediaWorkerPool] Restarting worker after timeout (${this.consecutiveTimeouts}/3): ${message}`);
    this.ready = false;
    this.handshakePromise = null;
    for (const job of this.pending.values()) {
      clearTimeout(job.timer);
      job.reject(new Error(message));
    }
    this.pending.clear();
    this.dispose();
  }

  _failWorker(err) {
    const message = err?.message || 'Worker runtime error';
    if (!this.failed) {
      this.lastError = message;
      console.warn(`[MediaWorkerPool] Falling back to main thread: ${message}`);
    }
    this.failed = true;
    this.ready = false;
    this.handshakePromise = null;
    for (const job of this.pending.values()) {
      clearTimeout(job.timer);
      job.reject(new Error(message));
    }
    this.pending.clear();
    this.dispose();
  }

  setCodecModuleUrl(url) {
    this.codecModuleUrl = typeof url === 'string' && url.trim() ? url.trim() : null;
  }

  get hasCodecModule() {
    return Boolean(this.codecModuleUrl);
  }

  _resolveWorkerUrl() {
    try {
      const base = globalThis.location?.href;
      if (base) {
        const u = new URL(this.workerUrl, base);
        if (!u.searchParams.has('_rdk_bypass')) u.searchParams.set('_rdk_bypass', '1');
        return u.href;
      }
    } catch { /* fall through */ }
    return this.workerUrl;
  }

  _ensureWorker() {
    if (!this.supported || this.failed) return null;
    if (this.worker) return this.worker;
    try {
      const w = new Worker(this._resolveWorkerUrl(), { type: 'module' });
      w.addEventListener('message', (ev) => {
        const { id, ok, result, error } = ev.data || {};
        const job = this.pending.get(id);
        if (!job) return;
        clearTimeout(job.timer);
        this.pending.delete(id);
        this.consecutiveTimeouts = 0;
        if (ok) job.resolve(result);
        else job.reject(new Error(error || 'Worker task failed'));
      });
      w.addEventListener('messageerror', () => {
        this._failWorker(new Error('Worker message serialization error'));
      });
      w.addEventListener('error', (err) => {
        this._failWorker(err);
      });
      this.worker = w;
      return w;
    } catch (err) {
      this._failWorker(err);
      return null;
    }
  }

  _postRaw(w, task, payload, transfer = [], timeoutMs = this.taskTimeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.taskTimeoutMs;
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        if (task === 'ping') {
          this._failWorker(new Error(`Worker task "${task}" timed out after ${limit} ms`));
        } else {
          this._restartWorker(new Error(`Worker task "${task}" timed out after ${limit} ms`));
        }
      }, limit);
      this.pending.set(id, { resolve, reject, timer });
      try {
        w.postMessage({ id, task, payload }, transfer);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async _ensureReady() {
    const w = this._ensureWorker();
    if (!w) return null;
    if (this.ready) return w;
    if (!this.handshakePromise) {
      this.handshakePromise = this._postRaw(w, 'ping', {}, [], this.handshakeTimeoutMs)
        .then((res) => {
          if (res !== 'pong') throw new Error(`Unexpected ping reply: ${res}`);
          this.ready = true;
          return w;
        })
        .catch((err) => {
          this._failWorker(err);
          throw err;
        });
    }
    return this.handshakePromise;
  }

  get active() {
    return Boolean(this.supported && !this.failed);
  }

  async run(task, payload, transfer = [], timeoutMs = this.taskTimeoutMs) {
    if (task === 'ping') {
      const w = this._ensureWorker();
      if (!w) throw new Error('Web Worker unavailable in this environment');
      return this._postRaw(w, task, payload, transfer, timeoutMs);
    }
    const w = await this._ensureReady();
    if (!w) throw new Error('Web Worker unavailable in this environment');
    return this._postRaw(w, task, payload, transfer, timeoutMs);
  }

  /**
   * Decodes PS1 MDEC BS v2/v3 bytes (.BS screen or .STR frame) off the main thread.
   * Returns { width, height, qscale, version, rgba, canvas, ok, mbDecoded, mbTotal, bytesUsed } or null.
   */
  async decodeMdecBs(bytes, { width, height, candidates, codecModuleUrl, skipCanvas = false } = {}) {
    const modUrl = codecModuleUrl || this.codecModuleUrl;
    if (!bytes?.length || !modUrl) return null;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const res = await this.run(
      'decodeMdecBs',
      { buffer: copy.buffer, width, height, candidates, codecModuleUrl: modUrl },
      [copy.buffer]
    );
    if (!res?.rgbaBuffer || !res.width || !res.height) return null;
    const rgba = new Uint8ClampedArray(res.rgbaBuffer);
    let canvas = null;
    if (!skipCanvas && typeof document !== 'undefined') {
      canvas = document.createElement('canvas');
      canvas.width = res.width;
      canvas.height = res.height;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const img = ctx.createImageData(res.width, res.height);
        img.data.set(rgba);
        ctx.putImageData(img, 0, 0);
      }
    }
    return {
      width: res.width,
      height: res.height,
      qscale: res.qscale,
      version: res.version,
      sizeWords: res.sizeWords,
      mbDecoded: res.mbDecoded,
      mbTotal: res.mbTotal,
      bytesUsed: res.bytesUsed,
      ok: res.ok,
      rgba,
      canvas,
    };
  }

  /**
   * Decodes PS1 MDEC BS v2/v3 bytes directly to planar YUV 4:2:0 (I420) off the main thread.
   */
  async decodeMdecBsI420(bytes, { width, height, codecModuleUrl } = {}) {
    const modUrl = codecModuleUrl || this.codecModuleUrl;
    if (!bytes?.length || !modUrl) return null;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const res = await this.run(
      'decodeMdecBsI420',
      { buffer: copy.buffer, width, height, codecModuleUrl: modUrl },
      [copy.buffer]
    );
    if (!res?.i420Buffer || !res.width || !res.height) return null;
    return {
      width: res.width,
      height: res.height,
      qscale: res.qscale,
      version: res.version,
      ok: res.ok,
      i420: new Uint8Array(res.i420Buffer),
    };
  }

  /**
   * Zero-IDCT DCT-domain transcode of PS1 MDEC BS v2/v3 bytes directly to Baseline JPEG.
   */
  async transcodeMdecBsJpeg(bytes, { width, height, codecModuleUrl } = {}) {
    const modUrl = codecModuleUrl || this.codecModuleUrl;
    if (!bytes?.length || !modUrl) return null;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const res = await this.run(
      'transcodeMdecBsJpeg',
      { buffer: copy.buffer, width, height, codecModuleUrl: modUrl },
      [copy.buffer]
    );
    if (!res?.jpegBuffer || !res.width || !res.height) return null;
    return {
      width: res.width,
      height: res.height,
      qscale: res.qscale,
      version: res.version,
      losslessAc: res.losslessAc,
      ok: res.ok,
      jpeg: new Uint8Array(res.jpegBuffer),
    };
  }

  /**
   * Decodes raw CD-XA ADPCM sectors (.STR interleaved audio) into a WAV Blob off the main thread.
   */
  async decodeXaSectorsToWavBlob(rawBytes, {
    sectors = 0,
    sectorRaw = 2352,
    subhdrOffset = 16,
    channels = 2,
    sampleRate = 37800,
    mode = 'str',
    filterFileNo = 1,
    filterCh = null,
    withPeaks = false,
    bins = 96,
    codecModuleUrl = null,
  } = {}) {
    const modUrl = codecModuleUrl || this.codecModuleUrl;
    if (!rawBytes?.length || !modUrl) return null;
    const copy = new Uint8Array(rawBytes.byteLength);
    copy.set(rawBytes);
    const res = await this.run(
      'decodeXaSectorsToWav',
      {
        buffer: copy.buffer,
        sectors,
        sectorRaw,
        subhdrOffset,
        channels,
        sampleRate,
        mode,
        filterFileNo,
        filterCh,
        withPeaks,
        bins,
        codecModuleUrl: modUrl,
      },
      [copy.buffer],
      25000
    );
    if (!res?.wavBuffer) return null;
    return {
      blob: new Blob([res.wavBuffer], { type: 'audio/wav' }),
      peaks: res.peaksBuffer ? new Float32Array(res.peaksBuffer) : null,
      channels: res.channels,
      sampleRate: res.sampleRate,
      frames: res.frames,
    };
  }

  /**
   * Decodes a single raw CD-XA sector chunk off-thread into interleaved Int16Array PCM
   * while preserving ADPCM filter state across consecutive chunks.
   */
  async decodeXaSectorChunk(rawBytes, {
    sectors = 0,
    sectorRaw = 2352,
    subhdrOffset = 16,
    channels = 2,
    sampleRate = 37800,
    mode = 'str',
    filterFileNo = 1,
    filterCh = null,
    prevState = null,
    codecModuleUrl = null,
  } = {}) {
    const modUrl = codecModuleUrl || this.codecModuleUrl;
    if (!rawBytes?.length || !modUrl) return null;
    const copy = new Uint8Array(rawBytes.byteLength);
    copy.set(rawBytes);
    const chCount = channels === 1 ? 1 : 2;
    const res = await this.run(
      'decodeXaSectors',
      {
        buffer: copy.buffer,
        sectors,
        sectorRaw,
        subhdrOffset,
        channels: chCount,
        sampleRate,
        mode,
        filterFileNo,
        filterCh,
        prevState,
        codecModuleUrl: modUrl,
      },
      [copy.buffer],
      20000
    );
    if (!res) return null;
    let pcm = new Int16Array(0);
    if (res.pcmBuffer?.byteLength) {
      const rawPart = new Int16Array(res.pcmBuffer);
      const expectedSamples = res.frames > 0 ? Math.min(rawPart.length, res.frames * chCount) : rawPart.length;
      pcm = expectedSamples === rawPart.length ? rawPart : rawPart.subarray(0, expectedSamples);
    }
    return {
      pcm,
      state: res.state || null,
      frames: res.frames || 0,
      channels: res.channels || chCount,
      sampleRate: res.sampleRate || sampleRate,
    };
  }

  /**
   * Streams raw CD-XA track chunks from session.readXaTrackRaw() into the Worker while keeping
   * ADPCM filter continuity across chunks, then encodes final WAV + waveform peaks off-thread.
   */
  async decodeXaTrackToWavWithPeaks(session, track, { chunkSec = 1024, bins = 96, codecModuleUrl = null } = {}) {
    const modUrl = codecModuleUrl || session?.workerCodecsUrl || this.codecModuleUrl;
    if (!session?.readXaTrackRaw || !track || !modUrl) return null;
    const totalSpan = track.endSec - track.startSec + 1;
    const chCount = track.channels === 1 ? 1 : 2;
    let state = null;
    let sampleRate = track.sampleRate || 37800;
    const pcmChunks = [];
    let totalSamples = 0;

    for (let rel = 0; rel < totalSpan; rel += chunkSec) {
      const chunk = await session.readXaTrackRaw(track, rel, Math.min(chunkSec, totalSpan - rel));
      if (!chunk?.raw?.length) break;
      sampleRate = chunk.sampleRate || sampleRate;
      const copy = new Uint8Array(chunk.raw.byteLength);
      copy.set(chunk.raw);
      const res = await this.run(
        'decodeXaSectors',
        {
          buffer: copy.buffer,
          sectors: chunk.sectors,
          sectorRaw: chunk.sectorRaw,
          subhdrOffset: chunk.subhdrOffset,
          channels: chCount,
          mode: 'xa',
          filterFileNo: 1,
          filterCh: chunk.ch,
          prevState: state,
          codecModuleUrl: modUrl,
        },
        [copy.buffer],
        20000
      );
      state = res.state;
      if (res.pcmBuffer?.byteLength) {
        const rawPart = new Int16Array(res.pcmBuffer);
        const expectedSamples = res.frames > 0 ? Math.min(rawPart.length, res.frames * chCount) : rawPart.length;
        const part = expectedSamples === rawPart.length ? rawPart : rawPart.subarray(0, expectedSamples);
        pcmChunks.push(part);
        totalSamples += part.length;
      }
    }
    if (!totalSamples) return null;
    const merged = new Int16Array(totalSamples);
    let pos = 0;
    for (const c of pcmChunks) { merged.set(c, pos); pos += c.length; }

    // Transfer merged PCM buffer for WAV encoding + peaks computation
    const peaksCopy = new Int16Array(merged);
    const [wavBuf, peaksBuf] = await Promise.all([
      this.run('pcmToWav', { pcm: merged, channels: chCount, sampleRate }, [merged.buffer]),
      this.run('audioPeaks', { buffer: peaksCopy.buffer, channels: chCount, bins }, [peaksCopy.buffer]).catch(() => null),
    ]);
    return {
      blob: new Blob([wavBuf], { type: 'audio/wav' }),
      peaks: peaksBuf ? new Float32Array(peaksBuf) : null,
      sampleRate,
    };
  }

  /**
   * Parses binary demo_input recordings off the main thread.
   */
  async parseDemoBytes(rawBytes, frameBytes = 6) {
    if (!rawBytes?.length) return [];
    const copy = new Uint8Array(rawBytes.byteLength);
    copy.set(rawBytes);
    return this.run('parseDemo', { buffer: copy.buffer, frameBytes }, [copy.buffer]);
  }

  async pcmToWavBlob(pcm, channels = 1, sampleRate = 11025, fallbackFn = null) {
    try {
      const copy = pcm instanceof Float32Array ? new Float32Array(pcm) : new Int16Array(pcm);
      const wavBuf = await this.run('pcmToWav', { pcm: copy, channels, sampleRate }, [copy.buffer]);
      return new Blob([wavBuf], { type: 'audio/wav' });
    } catch {
      if (typeof fallbackFn === 'function') return fallbackFn(pcm, channels, sampleRate);
      throw new Error('Failed to encode WAV');
    }
  }

  async computeAudioPeaks(pcm, channels = 1, bins = 96) {
    try {
      const int16 = pcm instanceof Int16Array ? new Int16Array(pcm) : Int16Array.from(pcm, v => (v | 0));
      const outBuf = await this.run('audioPeaks', { buffer: int16.buffer, channels, bins }, [int16.buffer]);
      return new Float32Array(outBuf);
    } catch {
      return null;
    }
  }

  async analyzeCanvas(canvas) {
    if (!canvas) return null;
    try {
      const ctx = canvas.getContext('2d');
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const copy = new Uint8ClampedArray(img.data);
      return await this.run(
        'analyzeImage',
        { buffer: copy.buffer, width: canvas.width, height: canvas.height },
        [copy.buffer]
      );
    } catch {
      return null;
    }
  }

  dispose() {
    for (const job of this.pending.values()) {
      clearTimeout(job.timer);
    }
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}
